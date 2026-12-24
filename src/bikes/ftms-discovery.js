import {FTMS_SERVICE_UUID} from './ftms-indoor-bike.js';
import {monotonicMs} from '../util/time.js';

// Lets autodetect pick up any standard (FTMS) bike without a setting, while
// keeping bikes we recognize by name first in line.

const NAMED_BIKE_HEAD_START_MS = 5000; // named bikes advertise several times in this window
const CANDIDATE_FRESH_MS = 10000; // don't connect to something that has stopped advertising
const INDOOR_BIKE_BIT = 1 << 5; // Fitness Machine Type field, FTMS 1.0 section 3.1.2

// What we've learned about nearby machines. Module-level because the app builds
// a new client for every connection attempt.
const ridden = new Set(); // someone pedalled it, so it is the rider's bike
const restingUntil = new Map(); // unused or unreachable, leave alone until this time

function keyOf(peripheral) {
  return String(peripheral?.address || peripheral?.id || '').toLowerCase();
}

export function resetFtmsDiscovery() {
  ridden.clear();
  restingUntil.clear();
}

export function markRidden(peripheral) {
  ridden.add(keyOf(peripheral));
}

export function isRidden(peripheral) {
  return ridden.has(keyOf(peripheral));
}

export function restMachine(peripheral, durationMs, now = monotonicMs()) {
  const key = keyOf(peripheral);
  restingUntil.set(key, Math.max(restingUntil.get(key) ?? 0, now + durationMs));
}

export function isResting(peripheral, now = monotonicMs()) {
  return now < (restingUntil.get(keyOf(peripheral)) ?? 0);
}

export function advertisesFtms(peripheral) {
  const uuids = peripheral?.advertisement?.serviceUuids || [];
  return uuids.some(uuid => String(uuid).toLowerCase() === FTMS_SERVICE_UUID);
}

/**
 * True unless the advertisement says the machine is something other than a bike.
 * The machine type is mandatory in the spec, but plenty of consoles leave it out.
 */
export function mayBeIndoorBike(peripheral) {
  const entry = (peripheral?.advertisement?.serviceData || [])
    .find(({uuid}) => String(uuid).toLowerCase() === FTMS_SERVICE_UUID);
  if (!entry || !Buffer.isBuffer(entry.data) || entry.data.length < 3) {
    return true;
  }
  return (entry.data.readUInt16LE(1) & INDOOR_BIKE_BIT) !== 0;
}

/**
 * Collects possible bikes during an autodetect scan and offers the closest one
 * once named bikes have had their head start.
 */
export class UnnamedBikeFinder {
  /**
   * @param {function} classify - returns a bike type for a peripheral, or null
   * @param {object} [options]
   * @param {number} [options.headStartMs] - how long named bikes get to show up first
   * @param {function} [options.now] - millisecond clock (tests)
   */
  constructor(classify, {headStartMs = NAMED_BIKE_HEAD_START_MS, now = monotonicMs} = {}) {
    this.classify = classify;
    this.headStartMs = headStartMs;
    this.now = now;
    this.firstSeenAt = null;
    this.candidates = new Map();
  }

  observe(peripheral) {
    const now = this.now();
    const key = keyOf(peripheral);
    if (peripheral?.connectable === false || isResting(peripheral, now) || !this.classify(peripheral)) {
      return;
    }
    if (this.firstSeenAt === null) {
      this.firstSeenAt = now;
    }
    this.candidates.set(key, {peripheral, seenAt: now});
  }

  ready() {
    return this.firstSeenAt !== null && this.now() - this.firstSeenAt >= this.headStartMs &&
      this.pick() !== null;
  }

  /** The strongest signal wins: the Pi sits next to the rider's bike. */
  pick() {
    const now = this.now();
    let best = null;
    for (const {peripheral, seenAt} of this.candidates.values()) {
      // Classify again: a name may have arrived since we first saw it.
      const type = now - seenAt <= CANDIDATE_FRESH_MS ? this.classify(peripheral) : null;
      if (type && (!best || signal(peripheral) > signal(best.peripheral))) {
        best = {type, peripheral};
      }
    }
    return best && {...best, guessed: true};
  }
}

function signal(peripheral) {
  return Number.isFinite(peripheral.rssi) ? peripheral.rssi : -Infinity;
}
