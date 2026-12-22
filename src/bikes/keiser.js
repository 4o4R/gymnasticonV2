import {EventEmitter} from 'events';
import {Timer} from '../util/timer.js';
import {ScanCoordinator, createScanTag, waitForPeripheral} from '../util/scan-coordinator.js';
import {tryMacAddress} from '../util/mac-address.js';
import {createDropoutFilter} from '../util/dropout-filter.js';
import {monotonicSeconds} from '../util/time.js';

export const KEISER_LOCALNAME = "M3";
// Keiser M Series Direct manufacturer-specific data starts with company ID 0x0102
// encoded little-endian as 0x02 0x01 (documented "Company ID" bytes 0 and 1).
const KEISER_COMPANY_ID_0 = 0x02;
const KEISER_COMPANY_ID_1 = 0x01;
const KEISER_VALUE_IDX_POWER = 10; // 16-bit power (watts) data offset within packet
const KEISER_VALUE_IDX_CADENCE = 6; // 16-bit cadence (1/10 rpm) data offset within packet
const KEISER_VALUE_IDX_HEART_RATE = 8; // 16-bit heart rate (1/10 bpm) data offset within packet
const KEISER_VALUE_IDX_CALORIES = 12; // 16-bit caloric burn (kcal) data offset within packet
const KEISER_VALUE_IDX_DURATION = 14; // 8-bit duration minutes/seconds offset within packet
const KEISER_VALUE_IDX_DISTANCE = 16; // 16-bit distance with unit flag offset within packet
const KEISER_VALUE_IDX_GEAR = 18; // 8-bit gear data offset within packet
const KEISER_DISTANCE_UNIT_FLAG = 0x8000; // bit 15 of the distance field: 1 = km, 0 = miles
const KEISER_DISTANCE_TENTHS_MASK = 0x7fff; // low 15 bits are distance x10 in the selected unit
const KEISER_MAX_PLAUSIBLE_SPEED = 40; // m/s; faster than a sprint, so treat as a bad delta
const KEISER_VALUE_IDX_REALTIME = 4; // Indicates whether the data present is realtime (0, or 128 to 227)
const KEISER_VALUE_IDX_EQUIPMENT_ID = 5; // 8-bit ordinal equipment identifier documented by Keiser (0..200)
const KEISER_EQUIPMENT_ID_MAX = 200; // Vendor range: "always be between 0 and 200"
const KEISER_VALUE_IDX_VER_MAJOR = 2; // 8-bit Version Major data offset within packet
const KEISER_VALUE_IDX_VER_MINOR = 3; // 8-bit Version Major data offset within packet
const KEISER_STATS_NEWVER_MINOR = 30; // Version Minor when broadcast interval was changed from ~ 2 sec to ~ 0.3 sec
const KEISER_STATS_TIMEOUT_OLD = 30.0; // Old Bike: If no stats received within 30 sec, reset power and cadence to 0
const KEISER_STATS_TIMEOUT_NEW = 20.0; // New Bike: If no stats received within 20 sec, reset power and cadence to 0
const KEISER_BIKE_TIMEOUT = 60.0; // Consider bike disconnected if no stats have been received for 60 sec / 1 minutes
import {loadDependency, toDefaultExport} from '../util/optional-deps.js';

function isBcdByte(value) {
  return Number.isInteger(value) && value >= 0 && value <= 0x99 &&
    (value & 0x0f) <= 9 && (value >> 4) <= 9;
}

function isKnownKeiserDataType(dataType) {
  // Spec: 0 = main real time, 1-99 = review intervals, 128-227 = real-time
  // intervals, 255 = main review. Values 100-127 and 228-254 are not defined.
  return dataType === 0 ||
    (dataType >= 1 && dataType <= 99) ||
    (dataType >= 128 && dataType <= 227) ||
    dataType === 255;
}

function isRealtimeKeiserDataType(dataType) {
  // https://dev.keiser.com/mseries/direct/#data-type
  // 0 = Main Real Time, 128-227 = interval Real Time. Review types are 1-99
  // (interval Review) and 255 (Main Review).
  return dataType === 0 || (dataType >= 128 && dataType <= 227);
}

function isRealtimeKeiserPayload(data) {
  return Buffer.isBuffer(data) &&
    data.length > KEISER_VALUE_IDX_REALTIME &&
    isRealtimeKeiserDataType(data.readUInt8(KEISER_VALUE_IDX_REALTIME));
}

function isNonRealtimeKeiserPayload(data) {
  return Buffer.isBuffer(data) &&
    data.length > KEISER_VALUE_IDX_REALTIME &&
    isKnownKeiserDataType(data.readUInt8(KEISER_VALUE_IDX_REALTIME)) &&
    !isRealtimeKeiserDataType(data.readUInt8(KEISER_VALUE_IDX_REALTIME));
}

function isValidKeiserData(data) {
  if (!Buffer.isBuffer(data)) {
    return false;
  }
  if (data.length < 4) {
    return false;
  }
  // Company ID is the Keiser prefix. The old 0x03 single-byte "magic" was not
  // part of the protocol and matched unrelated manufacturer payloads.
  if (data[0] !== KEISER_COMPANY_ID_0 || data[1] !== KEISER_COMPANY_ID_1) {
    return false;
  }
  // Version major/minor are transmitted as decimal (BCD) values, e.g. 06 30.
  if (!isBcdByte(data[KEISER_VALUE_IDX_VER_MAJOR]) ||
      data[KEISER_VALUE_IDX_VER_MAJOR] === 0 ||
      !isBcdByte(data[KEISER_VALUE_IDX_VER_MINOR])) {
    return false;
  }
  if (data.length > KEISER_VALUE_IDX_REALTIME && !isKnownKeiserDataType(data[KEISER_VALUE_IDX_REALTIME])) {
    return false;
  }
  if (data.length > KEISER_VALUE_IDX_EQUIPMENT_ID && data[KEISER_VALUE_IDX_EQUIPMENT_ID] > KEISER_EQUIPMENT_ID_MAX) {
    return false;
  }
  return true;
}

function extractKeiserPayloadFromData(data) {
  if (!Buffer.isBuffer(data)) {
    return null;
  }
  if (isValidKeiserData(data)) {
    return data;
  }
  // Some firmwares prepend a 2-byte company id before the Keiser payload.
  if (data.length >= 6 && isValidKeiserData(data.slice(2))) {
    return data.slice(2);
  }
  return null;
}

function extractKeiserPayload(advertisement) {
  if (!advertisement) {
    return null;
  }
  const manufacturer = extractKeiserPayloadFromData(advertisement.manufacturerData);
  if (manufacturer) {
    return manufacturer;
  }
  const serviceData = advertisement.serviceData || [];
  for (const entry of serviceData) {
    const candidate = extractKeiserPayloadFromData(entry?.data);
    if (candidate) {
      return candidate;
    }
  }
  return null;
}

/**
 * Normalize an operator-supplied equipment ID.
 *
 * Teaching note: Keiser documents the equipment ID as the "primary method of
 * identifying the equipment" and it survives MAC rotation, so it is the only
 * signal that still identifies the console when the adapter reports an
 * "unknown" address.
 *
 * @param {*} value - configured equipment ID (number or numeric string).
 * @returns {number|null} 0..200, or null when unset/invalid.
 */
export function normalizeEquipmentId(value) {
  if (value === undefined || value === null || value === '') {
    return null;
  }
  const parsed = Number.parseInt(String(value).trim(), 10);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > KEISER_EQUIPMENT_ID_MAX) {
    return null;
  }
  return parsed;
}

/**
 * Read the equipment ID from an advertisement's Keiser payload.
 * @param {object} advertisement - noble advertisement object.
 * @returns {number|null} the equipment ID, or null when the packet is too short.
 */
export function equipmentIdFromAdvertisement(advertisement) {
  const payload = extractKeiserPayload(advertisement);
  if (!payload || payload.length <= KEISER_VALUE_IDX_EQUIPMENT_ID) {
    return null;
  }
  return payload.readUInt8(KEISER_VALUE_IDX_EQUIPMENT_ID);
}

function isUsableAddress(address) {
  // Teaching note: BlueZ reports "unknown" (or an all-zero address) when it
  // cannot resolve the advertiser; neither value identifies a console.
  if (!address) {
    return false;
  }
  const normalized = String(address).toLowerCase();
  return normalized !== 'unknown' && !/^0{2}([:-]?0{2}){5}$/.test(normalized);
}

const debugModule = loadDependency('debug', '../../stubs/debug.cjs', import.meta);
const debuglog = toDefaultExport(debugModule)('gym:bikes:keiser');

// Keiser M Series consoles advertise M3 / M3i / M3i-TBT / M3iX (optionally
// prefixed with "Keiser" and suffixed with an identifier). Anchor at the start
// so unrelated names like "LE_WH-1000XM3" do not match.
const KEISER_NAME_PATTERN = /^(?:keiser[\s_-]*)?m3(?:i(?:[\s_-]*(?:tbt|x))?)?(?:#[\w-]+)?(?:[\s_-]*\d+)?$/i;
let warnedFactoryEquipmentId = false;

export function matchesKeiserName(peripheral) {
  const advertisement = peripheral?.advertisement ?? {};
  const name = typeof advertisement.localName === 'string' ? advertisement.localName : '';
  const payload = extractKeiserPayload(advertisement);
  const hasManufacturerData = Buffer.isBuffer(advertisement.manufacturerData) &&
    advertisement.manufacturerData.length > 0;

  if (isNonRealtimeKeiserPayload(payload)) {
    debuglog(`Device rejected: review-mode Keiser payload type=${payload.readUInt8(KEISER_VALUE_IDX_REALTIME)}`);
    return false;
  }

  // A structurally valid full Keiser telemetry payload identifies the console
  // even after it stops advertising its local name.
  if (payload && payload.length >= KEISER_VALUE_IDX_POWER + 2 && isRealtimeKeiserPayload(payload)) {
    debuglog(`Matched by Keiser payload: "${name || '(no name)'}"`);
    return true;
  }

  // Classic path: real consoles advertise names like "M3", "M3i", "M3i-TBT"
  // or "M3iX". A non-Keiser manufacturer payload contradicts the name.
  if (KEISER_NAME_PATTERN.test(name.trim()) && !hasManufacturerData) {
    debuglog(`Matched by name: "${name}"`);
    return true;
  }

  debuglog(`Device rejected: name="${name}", hasPayload=${!!payload}, addr=${peripheral?.address || 'unknown'}`);
  return false;
}

/**
 * Build the discover filter used while looking for the bike to connect to.
 *
 * Teaching note: a configured MAC address is authoritative. Several Keiser
 * consoles can be in range of one gym Pi, and every one of them advertises the
 * same "M3i" name and manufacturer magic, so falling back to the name/payload
 * heuristics would happily connect to (and then mix in) the neighbouring ride.
 *
 * The equipment ID (documented byte 5) is the vendor's primary identifier and
 * survives MAC rotation, so when it is configured it may select the console on
 * its own - which is the only way to preselect a bike whose adapter reports no
 * usable address.
 *
 * @param {string} [targetAddress] - normalized MAC address to isolate, if any
 * @param {number|string} [targetEquipmentId] - Keiser equipment ID to isolate, if any
 * @returns {FilterFunction} filter accepting only the configured console
 */
export function createKeiserPeripheralFilter(targetAddress, targetEquipmentId) {
  const target = normalizeAddress(targetAddress);
  const equipmentId = normalizeEquipmentId(targetEquipmentId);
  return (peripheral) => {
    const payload = extractKeiserPayload(peripheral?.advertisement);
    if (isNonRealtimeKeiserPayload(payload)) {
      return false;
    }
    if (equipmentId !== null) {
      if (equipmentIdFromAdvertisement(peripheral?.advertisement) === equipmentId) {
        return true;
      }
      // Keep accepting the pinned MAC so a console that omits its ID on some
      // advertisements is still discoverable.
      return Boolean(target && isUsableAddress(peripheral?.address) &&
        normalizeAddress(peripheral.address) === target);
    }
    if (target) {
      return isUsableAddress(peripheral?.address) && normalizeAddress(peripheral?.address) === target;
    }
    return matchesKeiserName(peripheral);
  };
}


/**
 * Estimate bike speed from the coarse distance field carried in Keiser
 * advertisements (0.1 km or 0.1 mi resolution).
 *
 * Teaching note: a single distance increment can cover 100 m or 161 m, so
 * speed is only recomputed when the distance value changes and the last
 * average is held in between. The first sample, a unit change, or a distance
 * decrease (console reset/wrap) only establishes a new baseline: the caller
 * gets `undefined` and can fall back to a cadence-based estimate.
 *
 * @param {object} [options]
 * @param {function} [options.now] - clock returning seconds (defaults to monotonicSeconds)
 * @returns {{update: function, reset: function}}
 */
export function createKeiserSpeedEstimator({now} = {}) {
  const clock = typeof now === 'function' ? now : monotonicSeconds;
  let lastDistance;
  let lastUnit;
  let lastTime;
  let lastSpeed;
  // False until lastTime was recorded at an actual distance transition. The
  // first observed distance can arrive mid-interval, so timing the first
  // increment from that observation would overstate speed several-fold.
  let hasTransitionAnchor;

  function resetBaseline() {
    lastDistance = undefined;
    lastUnit = undefined;
    lastTime = undefined;
    lastSpeed = undefined;
    hasTransitionAnchor = false;
  }

  return {
    update({distanceMeters, distanceUnit, cadence} = {}) {
      if (!Number.isFinite(cadence) || cadence <= 0) {
        resetBaseline();
        return 0;
      }
      if (!Number.isFinite(distanceMeters)) {
        resetBaseline();
        return undefined;
      }
      const time = clock();
      if (lastDistance === undefined ||
          lastUnit !== distanceUnit ||
          distanceMeters < lastDistance) {
        lastDistance = distanceMeters;
        lastUnit = distanceUnit;
        lastTime = time;
        lastSpeed = undefined;
        hasTransitionAnchor = false;
        return undefined;
      }
      if (distanceMeters === lastDistance) {
        return lastSpeed;
      }
      const deltaDistance = distanceMeters - lastDistance;
      const deltaTime = time - lastTime;
      lastDistance = distanceMeters;
      lastUnit = distanceUnit;
      lastTime = time;
      if (!hasTransitionAnchor) {
        // Anchor at the first observed transition; the next transition spans a
        // complete, known interval between two increments.
        hasTransitionAnchor = true;
        lastSpeed = undefined;
        return undefined;
      }
      if (!Number.isFinite(deltaTime) || deltaTime <= 0) {
        lastSpeed = undefined;
        return undefined;
      }
      const speed = deltaDistance / deltaTime;
      if (!Number.isFinite(speed) || speed > KEISER_MAX_PLAUSIBLE_SPEED) {
        lastSpeed = undefined;
        return undefined;
      }
      lastSpeed = speed;
      return speed;
    },
    reset() {
      resetBaseline();
    },
  };
}

/**
 * Handles communication with Keiser bikes
 * Developer documentation can be found at https://dev.keiser.com/mseries/direct/
 */

function createKeiserCancelledError() {
  const error = new Error('Keiser connection cancelled');
  error.code = 'KEISER_CONNECT_CANCELLED';
  return error;
}

function normalizeBikeDisconnectTimeout(value) {
  if (value === undefined || value === null || value === '') {
    return KEISER_BIKE_TIMEOUT;
  }
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) {
    return KEISER_BIKE_TIMEOUT;
  }
  // 0 (or a negative value) disables the Keiser-side disconnect timer just
  // like bikeDisconnectTimeout: 0 in the app configuration.
  return parsed > 0 ? parsed : 0;
}

export class KeiserBikeClient extends EventEmitter {
  constructor(noble, options = {}) {
    super();
    this.noble = noble;
    this.supportsHeartRate = true;
    this.targetAddress = normalizeAddress(options.address);
    this.targetEquipmentId = normalizeEquipmentId(options.equipmentId ?? options.keiserEquipmentId);
    this.state = 'disconnected';
    this.now = typeof options.now === 'function' ? options.now : monotonicSeconds;
    this.logger = options.logger || console;
    this.quietDiscovery = Boolean(options.quietDiscovery);
    this.bikeDisconnectTimeout = normalizeBikeDisconnectTimeout(
      options.bikeDisconnectTimeout ?? options.disconnectTimeout
    );
    this.statsTimeoutSecondsOverride = Number.isFinite(options.statsTimeout) && options.statsTimeout > 0
      ? options.statsTimeout
      : null;
    this.speedEstimator = createKeiserSpeedEstimator({now: this.now});
    // Beacon reception needs the radio scanning for the whole ride, so this
    // client holds a shared scan claim instead of restarting scans on its own.
    this.scanCoordinator = options.scanCoordinator || new ScanCoordinator(noble, {logger: options.logger || console});
    this.scanTag = options.scanTag || createScanTag('keiser');
    // Autodetect already matched a peripheral; reuse it instead of scanning again.
    this.preDiscoveredPeripheral = options.peripheral || null;
    this.onReceive = this.onReceive.bind(this);
    this.restartScan = this.restartScan.bind(this);
    this.onStatsTimeout = this.onStatsTimeout.bind(this);
    this.onBikeTimeout = this.onBikeTimeout.bind(this);

    this.statsTimeout = null;
    this.bikeTimeout = null;
    this.peripheral = null;
    this.connectionAttempt = null;
    this.lastDiagnostics = null;
    // Teaching note: cache stable identifiers so we can keep matching even if
    // the adapter reports an "unknown" address in later advertisements.
    this.peripheralId = null;
    this.peripheralAddress = null;
    this.peripheralName = null;
    this.peripheralSignature = null; // Teaching note: capture a small signature from the payload to match rotating addresses.
    this.peripheralEquipmentId = null; // Equipment ID captured at connect; identifies the console when its MAC is unusable.
    this.fixDropout = null;
    this.ignoredPackets = 0; // Teaching note: small counter to avoid log spam when we ignore packets.
    this.lastDiagnosticLogAt = null;
  }

  /**
   * Latest parsed Keiser diagnostics (heart rate, gear, calories, duration and
   * distance) from the most recent beacon. Exposed because the stats event is
   * consumed by the app's power/cadence pipeline, which discards extras.
   * @returns {object|null} a copy of the last parsed extras, or null.
   */
  get diagnostics() {
    return this.lastDiagnostics ? {...this.lastDiagnostics} : null;
  }

  logDiscovery(...args) {
    if (!this.quietDiscovery) {
      console.log(...args);
    }
  }

  /**
   * Bike behaves like a BLE beacon. Simulate connect by looking up MAC address
   * scanning and filtering subsequent announcements from this address.
   */
  async connect() {
    if (this.state !== 'disconnected') {
      throw new Error('Already connected');
    }

    const attempt = new EventEmitter();
    attempt.cancelled = false;
    this.connectionAttempt = attempt;
    this.state = 'connecting';
    const isCurrentAttempt = () => this.connectionAttempt === attempt && !attempt.cancelled;

    const filter = createKeiserPeripheralFilter(this.targetAddress, this.targetEquipmentId);
    const scanTimeoutFromEnv = Number.parseInt(process.env.GYMNASTICON_KEISER_SCAN_TIMEOUT_MS || '', 10);
    const scanTimeoutMs = Number.isFinite(scanTimeoutFromEnv) && scanTimeoutFromEnv > 0
      ? scanTimeoutFromEnv
      : 20000;
    if (this.targetAddress || this.targetEquipmentId !== null) {
      const selector = [
        this.targetAddress ? `address=${this.targetAddress}` : null,
        this.targetEquipmentId !== null ? `equipmentId=${this.targetEquipmentId}` : null,
      ].filter(Boolean).join(', ');
      this.logDiscovery(`[keiser] Starting Keiser bike scan (timeout: ${scanTimeoutMs}ms, ${selector})...`);
    } else {
      this.logDiscovery(`[keiser] Starting Keiser bike scan (timeout: ${scanTimeoutMs}ms)...`);
    }
    debuglog(`Starting Keiser bike scan with timeout ${scanTimeoutMs}ms`);

    try {
      // Hold the shared scan for the ride: accessory discovery timing out must
      // not stop the radio this client depends on for every later advertisement.
      await this.scanCoordinator.acquire(this.scanTag);
      if (!isCurrentAttempt()) {
        throw createKeiserCancelledError();
      }

      let peripheral;
      const preDiscovered = this.preDiscoveredPeripheral;
      this.preDiscoveredPeripheral = null;
      if (preDiscovered && filter(preDiscovered)) {
        peripheral = preDiscovered;
      } else {
        peripheral = await waitForPeripheral(this.noble, filter, {timeoutMs: scanTimeoutMs, cancellation: attempt});
      }
      if (!isCurrentAttempt()) {
        throw createKeiserCancelledError();
      }

      if (!peripheral) {
        this.logDiscovery('[keiser] ERROR: Bike not found (scan failed or interrupted)');
        this.logDiscovery('[keiser] Check: Is M3i powered on? Is it in BLE range? Does console show "M3i" or "M3"?');
        debuglog('Keiser bike not found after scan timeout - bike may not be powered on or in range');
        throw new Error('Unable to find Keiser bike - check bike power and BLE signal');
      }

      console.log(`[keiser] Found Keiser bike! address=${peripheral.address}`);
      debuglog(`Found Keiser bike: address=${peripheral.address} name=${peripheral?.advertisement?.localName}`);
      this.peripheral = peripheral;
      // Teaching note: save identifiers we will use to match future discover events.
      this.peripheralId = peripheral?.id || null;
      this.peripheralAddress = normalizeAddress(peripheral?.address);
      this.peripheralName = peripheral?.advertisement?.localName || null;
      // Teaching note: capture the vendor equipment ID now so later advertisements
      // can still be attributed to this console when the adapter reports an
      // "unknown" address or the MAC rotates.
      this.peripheralEquipmentId = equipmentIdFromAdvertisement(peripheral?.advertisement);
      if (this.peripheralEquipmentId !== null) {
        debuglog(`Keiser equipment ID: ${this.peripheralEquipmentId}`);
      }
      if (this.peripheralEquipmentId === 0 &&
          this.targetEquipmentId === null &&
          !this.targetAddress &&
          !warnedFactoryEquipmentId) {
        warnedFactoryEquipmentId = true;
        const warn = this.logger && typeof this.logger.warn === 'function'
          ? this.logger.warn.bind(this.logger)
          : console.warn.bind(console);
        warn('[keiser] Console reports equipment ID 0 (factory default). ' +
          'If multiple Keiser consoles are nearby, pin keiserAddress or keiserEquipmentId to avoid mixing rides.');
      }
      // Teaching note: store the first 4 bytes (company ID + version) so we can
      // match later packets even if the address rotates or the name disappears.
      const initialPayload = extractKeiserPayload(peripheral?.advertisement);
      if (Buffer.isBuffer(initialPayload) && initialPayload.length >= 4) {
        this.peripheralSignature = initialPayload.slice(0, 4).toString('hex');
      } else {
        this.peripheralSignature = null;
      }

      let statsTimeoutSeconds = KEISER_STATS_TIMEOUT_OLD;
      try {
        const payload = extractKeiserPayload(peripheral.advertisement);
        if (payload) {
          const {timeout} = bikeVersion(payload);
          statsTimeoutSeconds = timeout;
        } else {
          debuglog('Keiser bike manufacturer data unavailable; using default stats timeout');
        }
      } catch (error) {
        debuglog('Unable to determine Keiser bike firmware version', error);
      }
      if (this.statsTimeoutSecondsOverride !== null) {
        statsTimeoutSeconds = this.statsTimeoutSecondsOverride;
      }

      this.statsTimeout = new Timer(statsTimeoutSeconds, {repeats: false});
      this.statsTimeout.on('timeout', this.onStatsTimeout);

      if (this.bikeDisconnectTimeout > 0) {
        this.bikeTimeout = new Timer(this.bikeDisconnectTimeout, {repeats: false});
        this.bikeTimeout.on('timeout', this.onBikeTimeout);
      } else {
        this.bikeTimeout = null;
      }

      this.fixDropout = createDropoutFilter();
      this.speedEstimator.reset();

      // The coordinator owns scanStop repair for every holder while the scan is shared.
      this.noble.on('discover', this.onReceive);

      this.statsTimeout.reset();
      if (this.bikeTimeout) this.bikeTimeout.reset();
      this.state = 'connected';
    } catch (error) {
      if (this.connectionAttempt === attempt) {
        this.connectionAttempt = null;
        this.state = 'disconnecting';
        if (this.statsTimeout) {
          this.statsTimeout.cancel();
          this.statsTimeout = null;
        }
        if (this.bikeTimeout) {
          this.bikeTimeout.cancel();
          this.bikeTimeout = null;
        }
        this.noble.off('discover', this.onReceive);
        this.peripheral = null;
        this.fixDropout = null;
        await this.releaseScan();
        if (this.state === 'disconnecting') this.state = 'disconnected';
      }
      throw error;
    }
  }
  /**
   * Get the bike's MAC address.
   * @returns {string|undefined} mac address
   */
  get address() {
    if (!this.peripheral) {
      return undefined;
    }
    return tryMacAddress(this.peripheral.address) ?? this.peripheral.address;
  }

  /**
   * Handle data received from the bike.
   * @param {buffer} data - raw data encoded in proprietary format.
   * @emits BikeClient#data
   * @emits BikeClient#stats
   * @private
   */
  onReceive(peripheral) {
    if (this.state !== 'connected') {
      return;
    }
    if (!this.peripheral || !this.isMatchingPeripheral(peripheral)) {
      // Teaching note: only log a few ignored packets so we can debug address
      // changes without flooding the journal.
      this.ignoredPackets += 1;
      if (this.ignoredPackets <= 3) {
        debuglog(`ignored keiser packet (id=${peripheral?.id} address=${peripheral?.address} name=${peripheral?.advertisement?.localName})`);
      }
      return;
    }

    if (!this.fixDropout) {
      return;
    }

    try {
      const payload = extractKeiserPayload(peripheral.advertisement);
      if (!payload) {
        return;
      }

      const {type, payload: statsPayload} = parse(payload);
      if (type !== 'stats') {
        return;
      }

      // The shared dropout filter only returns power and cadence, so merge its
      // corrected values over the parsed payload to keep the extra fields.
      const fixed = this.fixDropout(statsPayload);
      const stats = {...statsPayload, ...fixed};
      const speed = this.speedEstimator.update({
        distanceMeters: statsPayload.distanceMeters,
        distanceUnit: statsPayload.distanceUnit,
        cadence: stats.cadence,
      });
      if (typeof speed === 'number' && Number.isFinite(speed)) {
        stats.speed = speed;
      }
      this.lastDiagnostics = {
        equipmentId: stats.equipmentId,
        heartRate: stats.heartRate,
        calories: stats.calories,
        durationSeconds: stats.durationSeconds,
        distanceMeters: stats.distanceMeters,
        distanceUnit: stats.distanceUnit,
        gear: stats.gear,
      };
      this.logDiagnostics(this.lastDiagnostics);
      this.emit(type, stats);
      if (this.statsTimeout) this.statsTimeout.reset();
      if (this.bikeTimeout) this.bikeTimeout.reset();
    } catch (e) {
      if (!/unable to parse message/.test(String(e))) {
        throw e;
      }
    }
  }
  /**
   * Throttled diagnostics log for Keiser extras (heart rate, gear, calories,
   * duration) that the app's power/cadence stats pipeline does not surface.
   * @private
   */
  logDiagnostics(diagnostics) {
    const line = `[keiser] heartRate=${diagnostics.heartRate ?? 'n/a'} gear=${diagnostics.gear ?? 'n/a'} ` +
      `calories=${diagnostics.calories ?? 'n/a'} duration=${diagnostics.durationSeconds ?? 'n/a'}s ` +
      `distance=${diagnostics.distanceMeters ?? 'n/a'}${diagnostics.distanceUnit || ''}`;
    debuglog(line);
    const now = this.now();
    if (this.lastDiagnosticLogAt === null || now - this.lastDiagnosticLogAt >= 5) {
      this.lastDiagnosticLogAt = now;
      if (this.logger && typeof this.logger.log === 'function') {
        this.logger.log(line);
      }
    }
  }

  /**
   * Handle beacon silence. The app owns zeroing metrics (bikeReceiveTimeout)
   * and disconnect timing (bikeDisconnectTimeout); emitting synthetic zero
   * stats here would reset the app's freshness timers. Only restart the shared
   * scan and reset the speed baseline.
   */
  async onStatsTimeout() {
    if (this.state !== 'connected') {
      return;
    }
    this.speedEstimator.reset();
    debuglog('Stats timeout exceeded');

    if (this.noble.state !== 'poweredOn') {
      debuglog('Stats timeout: Bluetooth adapter no longer powered on');
      this.onBikeTimeout();
      return;
    }

    const attempt = this.connectionAttempt;
    try {
      // Route through the coordinator: it owns the radio, so this either keeps
      // the shared scan running or restarts it if something else stopped it.
      await this.scanCoordinator.acquire(this.scanTag);
    } catch (err) {
      debuglog('Stats timeout: Unable to restart BLE scan', err);
    } finally {
      if (this.statsTimeout && this.state === 'connected' && this.connectionAttempt === attempt) {
        this.statsTimeout.reset();
      }
    }
  }

  async disconnect() {
    if (this.state === 'disconnected' || this.state === 'disconnecting') {
      return;
    }

    const wasConnected = this.state === 'connected';
    const attempt = this.connectionAttempt;
    this.connectionAttempt = null;
    if (attempt) {
      attempt.cancelled = true;
      attempt.emit('cancel');
    }
    this.state = 'disconnecting';

    if (this.statsTimeout) {
      this.statsTimeout.cancel();
      this.statsTimeout = null;
    }
    if (this.bikeTimeout) {
      this.bikeTimeout.cancel();
      this.bikeTimeout = null;
    }

    this.noble.off('discover', this.onReceive);
    this.noble.off('scanStop', this.restartScan);

    // Only stop the radio if nothing else (accessories) still needs it.
    await this.releaseScan();

    const address = this.address;
    this.peripheral = null;
    this.peripheralId = null;
    this.peripheralAddress = null;
    this.peripheralName = null;
    this.peripheralSignature = null;
    this.peripheralEquipmentId = null;
    this.fixDropout = null;
    this.ignoredPackets = 0;
    this.lastDiagnostics = null;
    this.speedEstimator.reset();

    this.state = 'disconnected';
    if (wasConnected) {
      this.emit('disconnect', {address});
    }
  }

  /**
   * Consider Bike disconnected after certain time
   */
  onBikeTimeout() {
    if (this.state !== 'connected') {
      return;
    }
    debuglog('M3 Bike disconnected');
    this.disconnect().catch((err) => debuglog('error disconnecting after timeout', err));
  }

  /**
   * Drop this client's claim on the shared scan.
   * @private
   */
  async releaseScan() {
    try {
      await this.scanCoordinator.release(this.scanTag);
    } catch (error) {
      debuglog('Unable to release shared Keiser scan', error);
    }
  }

  /**
   * Restart BLE scanning while in connected state
   * Workaround for noble stopping to scan after connect to bleno
   * See https://github.com/noble/noble/issues/223
   */
  async restartScan() {
    if (this.state !== 'connected') {
      return;
    }
    try {
      // Re-acquire through the coordinator: it owns the radio, so a scanStop
      // caused by an accessory cleanup is restarted without stealing the
      // adapter or fighting another client's scan.
      await this.scanCoordinator.acquire(this.scanTag);
    } catch (err) {
      debuglog('Unable to restart BLE scan', err);
    }
  }

  isMatchingPeripheral(peripheral) {
    if (!peripheral) {
      return false;
    }
    const address = normalizeAddress(peripheral?.address);
    const usableAddress = isUsableAddress(peripheral?.address);
    const payload = extractKeiserPayload(peripheral?.advertisement);
    const equipmentId = equipmentIdFromAdvertisement(peripheral?.advertisement);

    // An explicitly configured equipment ID survives usable MAC rotation too.
    // Discovery already accepts either selector, so reception must agree.
    if (this.targetEquipmentId !== null && equipmentId !== null) {
      return equipmentId === this.targetEquipmentId ||
        Boolean(this.targetAddress && usableAddress && address === this.targetAddress);
    }

    // With only a pinned MAC, preserve strict isolation when an address exists.
    if (this.targetAddress && usableAddress) {
      return address === this.targetAddress;
    }

    // In factory-default mode (no explicit selector), a usable MAC/id identifies
    // the console we connected to. Check it before the captured equipment ID so
    // two consoles reporting 0 cannot be mixed together.
    if (!this.targetAddress && usableAddress) {
      if (this.peripheralId && peripheral.id === this.peripheralId) {
        return true;
      }
      if (isUsableAddress(this.peripheralAddress) && address && address === this.peripheralAddress) {
        return true;
      }
      if (isUsableAddress(this.peripheralAddress)) {
        return false;
      }
    }

    // The adapter could not resolve an address (BlueZ reports "unknown", and
    // some consoles rotate theirs). Dropping the ride here is worse than using
    // the identifier Keiser documents as primary: the equipment ID travels in
    // every packet and still separates one console from its neighbour.
    const expectedEquipmentId = this.targetEquipmentId !== null
      ? this.targetEquipmentId
      : this.peripheralEquipmentId;
    if (expectedEquipmentId !== null && expectedEquipmentId !== undefined) {
      if (equipmentId !== null && equipmentId !== undefined) {
        return equipmentId === expectedEquipmentId;
      }
    }

    // No pinned MAC: keep the original best-effort matching for a console that
    // was picked by name/payload.
    if (!this.targetAddress) {
      // Teaching note: prefer the stable noble id when available.
      if (this.peripheralId && peripheral.id === this.peripheralId) {
        return true;
      }
      // Teaching note: fall back to normalized MAC address comparison.
      if (this.peripheralAddress && address && address === this.peripheralAddress) {
        return true;
      }
      if (!payload) {
        return false;
      }
      const nameMatches = this.peripheralName && peripheral?.advertisement?.localName === this.peripheralName;
      if (nameMatches) {
        return true;
      }
      // Teaching note: if the address rotates or the name disappears, fall back
      // to the signature match (magic + version bytes).
      if (this.peripheralSignature && Buffer.isBuffer(payload) && payload.length >= 4) {
        const signature = payload.slice(0, 4).toString('hex');
        if (signature === this.peripheralSignature) {
          return true;
        }
      }
      // Teaching note: previously we accepted any nameless device whose payload
      // started with the Keiser magic prefix. That prefix (02 01) is also the
      // ubiquitous BLE "Flags" AD structure, so this matched arbitrary devices.
      // Without a matching name, address, id, or captured payload signature we
      // cannot safely identify the bike, so we no longer guess here.
      return false;
    }

    // Pinned MAC, unusable address, and neither side exposed an equipment ID:
    // fall back to the payload signature captured at connect rather than
    // silently dropping every packet.
    if (!payload) {
      return false;
    }
    if (this.peripheralSignature && Buffer.isBuffer(payload) && payload.length >= 4) {
      return payload.slice(0, 4).toString('hex') === this.peripheralSignature;
    }
    return false;
  }
}

function normalizeAddress(address) {
  if (!address) {
    return null;
  }
  return (tryMacAddress(address) ?? String(address)).toLowerCase();
}

/**
 * Determine Keiser Bike Firmware version.
 * This helps determine the correct value for the Stats
 * timeout. Older versions of the bike send data only every
 * 2 seconds, while newer bikes send data every 300 ms.
 * @param {buffer} data - raw characteristic value.
 * @returns {string} version - bike version number as string
 * @returns {object} timeout - stats timeout for this bike version
 */
export function bikeVersion(data) {
  let version = "Unknown";
  let timeout = KEISER_STATS_TIMEOUT_OLD;
  // Teaching note: validate the magic header before reading version bytes.
  if (!isValidKeiserData(data)) {
    throw new Error('unable to parse bike version data');
  }
  const major = data.readUInt8(KEISER_VALUE_IDX_VER_MAJOR);
  const minor = data.readUInt8(KEISER_VALUE_IDX_VER_MINOR);
  version = major.toString(16) + "." + minor.toString(16);
  if ((major === 6) && (minor >= parseInt(KEISER_STATS_NEWVER_MINOR, 16))) {
    timeout = KEISER_STATS_TIMEOUT_NEW;
  }
  debuglog(`Keiser M3 bike version: ${version} (Stats timeout: ${timeout} sec.)`);
  return { version, timeout };
}

/**
 * Parse Keiser Bike Data characteristic value.
 * Consider if provided value are realtime or review mode
 * See https://dev.keiser.com/mseries/direct/#data-type
 * @param {buffer} data - raw characteristic value.
 * @returns {object} message - parsed message
 * @returns {string} message.type - message type
 * @returns {object} message.payload - message payload
 */
export function parse(data) {
  // Teaching note: validate the header and ensure we have enough bytes to read
  // power + cadence values without throwing.
  if (!isValidKeiserData(data)) {
    throw new Error('unable to parse message');
  }
  if (data.length < KEISER_VALUE_IDX_POWER + 2) {
    throw new Error('unable to parse message');
  }
  const realtime = data.readUInt8(KEISER_VALUE_IDX_REALTIME);
  // Teaching note: the vendor documents real-time data-type as 0 or 128..227;
  // 1-99 and 255 are review-mode averages and carry no live telemetry.
  if (isRealtimeKeiserDataType(realtime)) {
    // Realtime data received
    const power = data.readUInt16LE(KEISER_VALUE_IDX_POWER);
    const cadence = Math.round(data.readUInt16LE(KEISER_VALUE_IDX_CADENCE) / 10);
    const equipmentId = data.length > KEISER_VALUE_IDX_EQUIPMENT_ID
      ? data.readUInt8(KEISER_VALUE_IDX_EQUIPMENT_ID)
      : undefined; // Older/short frames omit the identifier; leave it undefined rather than guessing.
    const payload = {power, cadence, equipmentId};

    if (data.length >= KEISER_VALUE_IDX_HEART_RATE + 2) {
      const rawHeartRate = data.readUInt16LE(KEISER_VALUE_IDX_HEART_RATE);
      payload.heartRate = rawHeartRate === 0 ? 0 : Math.round(rawHeartRate / 10);
    } else {
      payload.heartRate = 0;
    }
    if (data.length >= KEISER_VALUE_IDX_CALORIES + 2) {
      payload.calories = data.readUInt16LE(KEISER_VALUE_IDX_CALORIES);
    }
    if (data.length >= KEISER_VALUE_IDX_DURATION + 2) {
      const minutes = data.readUInt8(KEISER_VALUE_IDX_DURATION);
      const seconds = data.readUInt8(KEISER_VALUE_IDX_DURATION + 1);
      payload.durationSeconds = minutes * 60 + seconds;
    }
    if (data.length >= KEISER_VALUE_IDX_DISTANCE + 2) {
      const rawDistance = data.readUInt16LE(KEISER_VALUE_IDX_DISTANCE);
      const metric = (rawDistance & KEISER_DISTANCE_UNIT_FLAG) !== 0;
      const tenths = rawDistance & KEISER_DISTANCE_TENTHS_MASK;
      payload.distanceMeters = (tenths / 10) * (metric ? 1000 : 1609.344);
      payload.distanceUnit = metric ? 'km' : 'mi';
    }
    if (data.length >= KEISER_VALUE_IDX_GEAR + 1) {
      payload.gear = data.readUInt8(KEISER_VALUE_IDX_GEAR);
    }

    return {type: 'stats', payload};
  }
  throw new Error('unable to parse message');
}
