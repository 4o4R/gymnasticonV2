import {performance} from 'perf_hooks';

// Shared decoding for the Bluetooth LE FTMS Indoor Bike Data characteristic (0x2AD2).
// The IC4/IC5 family and the IC8/C6 consoles publish the same characteristic, so
// the flag-driven walk lives here instead of being duplicated in each client.

export const FTMS_SERVICE_UUID = '1826'; // Fitness Machine Service.
export const INDOOR_BIKE_DATA_UUID = '2ad2'; // Indoor Bike Data characteristic.

// Indoor Bike Data field flags (FTMS 1.0, 4.9.1). Fields appear in bit order
// after the 16-bit flag word; bit 0 ("more data") set means instantaneous speed
// is ABSENT, which is why that one flag is inverted compared to the others.
const IBD_FLAG_MORE_DATA = 0x0001;
const IBD_FLAG_AVERAGE_SPEED = 0x0002;
const IBD_FLAG_INSTANTANEOUS_CADENCE = 0x0004;
const IBD_FLAG_AVERAGE_CADENCE = 0x0008;
const IBD_FLAG_TOTAL_DISTANCE = 0x0010;
const IBD_FLAG_RESISTANCE_LEVEL = 0x0020;
const IBD_FLAG_INSTANTANEOUS_POWER = 0x0040;
const IBD_FLAG_AVERAGE_POWER = 0x0080;
const IBD_FLAG_TOTAL_ENERGY = 0x0100;
const IBD_FLAG_ENERGY_PER_HOUR = 0x0200;
const IBD_FLAG_ENERGY_PER_MINUTE = 0x0400;
const IBD_FLAG_HEART_RATE = 0x0800;
const IBD_FLAG_METABOLIC_EQUIVALENT = 0x1000;
const IBD_FLAG_ELAPSED_TIME = 0x2000;
const IBD_FLAG_REMAINING_TIME = 0x4000;

const PARSE_ERROR = 'unable to parse message';

/**
 * Parse an Indoor Bike Data characteristic value.
 * @param {buffer} data - raw characteristic value.
 * @returns {object} message - parsed message; a field is only present when its flag says so
 * @returns {number} [message.power] - instantaneous power (watts)
 * @returns {number} [message.cadence] - instantaneous cadence (rpm)
 * @returns {number} [message.speed] - instantaneous speed (m/s)
 * @returns {number} [message.resistance] - console resistance level (0..100 on IC8/C6)
 * @returns {number} [message.totalEnergy] - total energy (kcal)
 * @returns {number} [message.energyPerHour] - energy per hour (kcal/h)
 * @returns {number} [message.energyPerMinute] - energy per minute (kcal/min)
 * @returns {number} [message.heartRate] - heart rate (bpm)
 * @returns {number} [message.metabolicEquivalent] - metabolic equivalent (0.1 units)
 * @returns {number} [message.elapsedSeconds] - elapsed time (seconds)
 * @returns {number} [message.remainingSeconds] - remaining time (seconds)
 */
export function parseIndoorBikeData(data) {
  // Teaching note: this characteristic is variable-length. The 16-bit flag word
  // lists which fields follow, and they are laid out in bit order, so every
  // offset depends on the flags. Reading fixed offsets turned a cadence-only
  // frame into garbage power/cadence values.
  //
  // Teaching note: the IC4 family sends the bare flag word with no vendor magic
  // prefix (the old fixed-offset decoder checked only that the payload started
  // with the speed+cadence+power flags byte 0x44). Validating that the declared
  // layout is actually walkable is therefore the compatibility check these
  // consoles need: the first two bytes must exist, and every field the flags
  // declare up to the last one we report must have arrived in full.
  //
  // We validate up to average power (bit 7) strictly because existing
  // callers/tests rely on that contract. Fields after it (energy, heart rate,
  // elapsed time, ...) never shift the offsets above, so a frame that stops
  // early there is still usable and those tail fields are decoded best-effort.
  if (!Buffer.isBuffer(data) || data.length < 2) {
    throw new Error(PARSE_ERROR);
  }

  const flags = data.readUInt16LE(0);
  const parsed = {};
  let offset = 2;

  if (!(flags & IBD_FLAG_MORE_DATA)) {
    const rawSpeed = readField(data, offset, 2);
    offset += 2;
    // 0.01 km/h units; 0 means "not reported right now".
    if (rawSpeed > 0) {
      parsed.speed = (rawSpeed / 100) * (1000 / 3600);
    }
  }
  if (flags & IBD_FLAG_AVERAGE_SPEED) {
    readField(data, offset, 2);
    offset += 2;
  }
  if (flags & IBD_FLAG_INSTANTANEOUS_CADENCE) {
    // Cadence is expressed in half RPM increments.
    parsed.cadence = Math.round(readField(data, offset, 2) / 2);
    offset += 2;
  }
  if (flags & IBD_FLAG_AVERAGE_CADENCE) {
    readField(data, offset, 2);
    offset += 2;
  }
  if (flags & IBD_FLAG_TOTAL_DISTANCE) {
    readField(data, offset, 3);
    offset += 3;
  }
  if (flags & IBD_FLAG_RESISTANCE_LEVEL) {
    // Preserve this profile's existing two-byte resistance layout. Other
    // console layouts need captures before changing the field width or scale.
    parsed.resistance = readField(data, offset, 2, true);
    offset += 2;
  }
  if (flags & IBD_FLAG_INSTANTANEOUS_POWER) {
    parsed.power = readField(data, offset, 2, true); // Power is a signed 16-bit integer (watts).
    offset += 2;
  }
  if (flags & IBD_FLAG_AVERAGE_POWER) {
    readField(data, offset, 2, true);
    offset += 2;
  }

  // Tail fields after average power are optional and best-effort: a frame
  // truncated inside them keeps everything decoded so far instead of failing.
  if (flags & IBD_FLAG_TOTAL_ENERGY) {
    const value = readTailField(data, offset, 2);
    if (value === undefined) return parsed;
    parsed.totalEnergy = value;
    offset += 2;
  }
  if (flags & IBD_FLAG_ENERGY_PER_HOUR) {
    const value = readTailField(data, offset, 2);
    if (value === undefined) return parsed;
    parsed.energyPerHour = value;
    offset += 2;
  }
  if (flags & IBD_FLAG_ENERGY_PER_MINUTE) {
    const value = readTailField(data, offset, 1);
    if (value === undefined) return parsed;
    parsed.energyPerMinute = value;
    offset += 1;
  }
  if (flags & IBD_FLAG_HEART_RATE) {
    const value = readTailField(data, offset, 1);
    if (value === undefined) return parsed;
    parsed.heartRate = value;
    offset += 1;
  }
  if (flags & IBD_FLAG_METABOLIC_EQUIVALENT) {
    const value = readTailField(data, offset, 1);
    if (value === undefined) return parsed;
    parsed.metabolicEquivalent = value / 10;
    offset += 1;
  }
  if (flags & IBD_FLAG_ELAPSED_TIME) {
    const value = readTailField(data, offset, 2);
    if (value === undefined) return parsed;
    parsed.elapsedSeconds = value;
    offset += 2;
  }
  if (flags & IBD_FLAG_REMAINING_TIME) {
    const value = readTailField(data, offset, 2);
    if (value === undefined) return parsed;
    parsed.remainingSeconds = value;
  }

  return parsed;
}

/**
 * Assemble one FTMS data record. Every notification is a complete record:
 * flag bit 0 means instantaneous speed is absent, not that the record is
 * fragmented. The class is retained for callers that construct/reset it.
 */
export class IndoorBikeDataAssembler {
  constructor({now = () => performance.now(), timeoutMs = 2000} = {}) {
    // Retained for API compatibility; no cross-notification state is kept.
    this.now = now;
    this.timeoutMs = timeoutMs;
  }

  reset() {
    // No pending fragments to discard.
  }

  push(data) {
    return parseIndoorBikeData(data);
  }
}

/**
 * Read a numeric field, failing gracefully when the frame is truncated.
 * @private
 */
function readField(data, offset, size, signed = false) {
  // Teaching note: a short/fragmented frame must be rejected gracefully.
  // Reading past the end would throw RangeError, which callers do not swallow
  // (they only filter "unable to parse message"), crashing the app.
  if (offset + size > data.length) {
    throw new Error(PARSE_ERROR);
  }
  return readUnsigned(data, offset, size, signed);
}

function readTailField(data, offset, size) {
  if (offset + size > data.length) {
    return undefined;
  }
  return readUnsigned(data, offset, size, false);
}

function readUnsigned(data, offset, size, signed) {
  if (size === 1) {
    return data.readUInt8(offset);
  }
  if (size === 3) {
    return data.readUIntLE(offset, 3);
  }
  return signed ? data.readInt16LE(offset) : data.readUInt16LE(offset);
}
