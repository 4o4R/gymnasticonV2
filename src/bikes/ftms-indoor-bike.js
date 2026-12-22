import {performance} from 'perf_hooks';

// Shared decoding for the Bluetooth LE FTMS Indoor Bike Data characteristic (0x2AD2).
// The IC4/IC5 family and the IC8/C6 consoles publish the same characteristic, so
// the flag-driven walk lives here instead of being duplicated in each client.

export const FTMS_SERVICE_UUID = '1826'; // Fitness Machine Service.
export const INDOOR_BIKE_DATA_UUID = '2ad2'; // Indoor Bike Data characteristic.

// Indoor Bike Data flags, Bluetooth SIG Fitness Machine Service 1.0,
// section 4.9.1 (Flags field, Table 4.10). Present fields follow the 16-bit
// flag word in ascending bit order.
//
// Bit 0 is the inverted "More Data" bit: when it is 0 the first field is
// Instantaneous Speed; when it is set, Instantaneous Speed is omitted and the
// record continues in the next notification (spec 4.9.1 split record).
//
// Bit 8 gates a group of three fields, not one: Total Energy (uint16), Energy
// Per Hour (uint16) and Energy Per Minute (uint8) always travel together.
export const IBD_FLAG_MORE_DATA = 0x0001;
export const IBD_FLAG_AVERAGE_SPEED = 0x0002; // uint16, 0.01 km/h
export const IBD_FLAG_INSTANTANEOUS_CADENCE = 0x0004; // uint16, 0.5 rpm
export const IBD_FLAG_AVERAGE_CADENCE = 0x0008; // uint16, 0.5 rpm
export const IBD_FLAG_TOTAL_DISTANCE = 0x0010; // uint24, 1 m
export const IBD_FLAG_RESISTANCE_LEVEL = 0x0020; // sint16 (two bytes)
export const IBD_FLAG_INSTANTANEOUS_POWER = 0x0040; // sint16, 1 W
export const IBD_FLAG_AVERAGE_POWER = 0x0080; // sint16, 1 W
export const IBD_FLAG_EXPENDED_ENERGY = 0x0100; // Total Energy u16 + Energy Per Hour u16 + Energy Per Minute u8
export const IBD_FLAG_HEART_RATE = 0x0200; // uint8, 1 bpm
export const IBD_FLAG_METABOLIC_EQUIVALENT = 0x0400; // uint8, 0.1
export const IBD_FLAG_ELAPSED_TIME = 0x0800; // uint16, 1 s
export const IBD_FLAG_REMAINING_TIME = 0x1000; // uint16, 1 s

const PARSE_ERROR = 'unable to parse message';

/**
 * Parse an Indoor Bike Data characteristic value.
 * @param {buffer} data - raw characteristic value.
 * @returns {object} message - parsed message; a field is only present when its flag says so
 * @returns {number} [message.power] - instantaneous power (watts)
 * @returns {number} [message.cadence] - instantaneous cadence (rpm)
 * @returns {number} [message.speed] - instantaneous speed (m/s)
 * @returns {number} [message.resistance] - console resistance level
 * @returns {number} [message.totalEnergy] - total energy (kcal)
 * @returns {number} [message.energyPerHour] - energy per hour (kcal/h)
 * @returns {number} [message.energyPerMinute] - energy per minute (kcal/min)
 * @returns {number} [message.heartRate] - heart rate (bpm)
 * @returns {number} [message.metabolicEquivalent] - metabolic equivalent (0.1 units)
 * @returns {number} [message.elapsedSeconds] - elapsed time (seconds)
 * @returns {number} [message.remainingSeconds] - remaining time (seconds)
 */
export function parseIndoorBikeData(data) {
  return parseIndoorBikeDataDetailed(data).fields;
}

/**
 * Parse an Indoor Bike Data characteristic value and report how many bytes the
 * declared fields consumed.
 *
 * Heads fields through Average Power (bit 7) stay strict: a truncation throws
 * "unable to parse message". Tail fields (bit 8 onwards) are best-effort: a
 * frame that stops inside them keeps the complete fields already decoded and
 * never shifts later fields out of alignment.
 *
 * @param {buffer} data - raw characteristic value.
 * @returns {{flags: number, fields: object, bytesConsumed: number, remainingBytes: number, truncated: boolean}}
 */
export function parseIndoorBikeDataDetailed(data) {
  if (!Buffer.isBuffer(data) || data.length < 2) {
    throw new Error(PARSE_ERROR);
  }

  const flags = data.readUInt16LE(0);
  const has = flag => (flags & flag) !== 0;
  const fields = {};
  let offset = 2;

  // Bits 0..7: strict walk in bit order (existing contract).
  if (!has(IBD_FLAG_MORE_DATA)) {
    const rawSpeed = readField(data, offset, 2);
    offset += 2;
    // 0.01 km/h units; 0 means "not reported right now".
    if (rawSpeed > 0) {
      fields.speed = (rawSpeed / 100) * (1000 / 3600);
    }
  }
  if (has(IBD_FLAG_AVERAGE_SPEED)) {
    readField(data, offset, 2);
    offset += 2;
  }
  if (has(IBD_FLAG_INSTANTANEOUS_CADENCE)) {
    // Cadence is expressed in half RPM increments.
    fields.cadence = Math.round(readField(data, offset, 2) / 2);
    offset += 2;
  }
  if (has(IBD_FLAG_AVERAGE_CADENCE)) {
    readField(data, offset, 2);
    offset += 2;
  }
  if (has(IBD_FLAG_TOTAL_DISTANCE)) {
    readField(data, offset, 3);
    offset += 3;
  }
  if (has(IBD_FLAG_RESISTANCE_LEVEL)) {
    // Two-byte resistance layout shared by this profile's consoles.
    fields.resistance = readField(data, offset, 2, true);
    offset += 2;
  }
  if (has(IBD_FLAG_INSTANTANEOUS_POWER)) {
    fields.power = readField(data, offset, 2, true); // Power is a signed 16-bit integer (watts).
    offset += 2;
  }
  if (has(IBD_FLAG_AVERAGE_POWER)) {
    readField(data, offset, 2, true);
    offset += 2;
  }

  // Bits 8..12: best-effort tail. Every field is read in bit order and only
  // advances the offset when complete; a short tail stops the walk so later
  // fields are never decoded from shifted bytes.
  let truncated = false;
  const readTail = (size, signed = false) => {
    if (offset + size > data.length) {
      truncated = true;
      return undefined;
    }
    const value = readUnsigned(data, offset, size, signed);
    offset += size;
    return value;
  };

  if (has(IBD_FLAG_EXPENDED_ENERGY)) {
    const totalEnergy = readTail(2);
    if (totalEnergy !== undefined) fields.totalEnergy = totalEnergy;
    if (!truncated) {
      const energyPerHour = readTail(2);
      if (energyPerHour !== undefined) fields.energyPerHour = energyPerHour;
    }
    if (!truncated) {
      const energyPerMinute = readTail(1);
      if (energyPerMinute !== undefined) fields.energyPerMinute = energyPerMinute;
    }
  }
  if (has(IBD_FLAG_HEART_RATE) && !truncated) {
    const value = readTail(1);
    if (value !== undefined) fields.heartRate = value;
  }
  if (has(IBD_FLAG_METABOLIC_EQUIVALENT) && !truncated) {
    const value = readTail(1);
    if (value !== undefined) fields.metabolicEquivalent = value / 10;
  }
  if (has(IBD_FLAG_ELAPSED_TIME) && !truncated) {
    const value = readTail(2);
    if (value !== undefined) fields.elapsedSeconds = value;
  }
  if (has(IBD_FLAG_REMAINING_TIME) && !truncated) {
    const value = readTail(2);
    if (value !== undefined) fields.remainingSeconds = value;
  }

  return {
    flags,
    fields,
    bytesConsumed: offset,
    remainingBytes: data.length - offset,
    truncated,
  };
}

/**
 * Assemble FTMS Indoor Bike Data records.
 *
 * FTMS 1.0 section 4.9.1 marks a split record with the inverted "More Data"
 * bit (bit 0): the flag is set to 1 while the record is incomplete and the
 * final notification clears it and carries Instantaneous Speed. Real IC4/IC8
 * consoles do split records this way (a bit0=1 frame with cadence/power
 * followed by a bit0=0 frame with speed), so fragments are merged and held
 * until the completing frame arrives.
 *
 * Some consoles also set bit 0 on self-contained frames and never clear it.
 * Two guards stop those from stalling or flickering:
 *  - A field flag repeated across notifications can only mean a new record
 *    started, so the pending record is emitted and the new frame begins the
 *    next one.
 *  - If a fragment is older than timeoutMs, it is discarded before the next
 *    notification is parsed so old fields cannot leak into a later record.
 */
export class IndoorBikeDataAssembler {
  constructor({now = () => performance.now(), timeoutMs = 2000} = {}) {
    this.now = now;
    this.timeoutMs = timeoutMs;
    this.reset();
  }

  reset() {
    this.pending = null;
    this.startedAt = null;
  }

  push(data) {
    let parsed;
    try {
      parsed = parseIndoorBikeDataDetailed(data);
    } catch (error) {
      this.reset();
      throw error;
    }
    const {flags, fields} = parsed;
    const more = (flags & IBD_FLAG_MORE_DATA) !== 0;
    const now = this.now();

    if (this.pending && now - this.startedAt >= this.timeoutMs) {
      // A stalled fragment must never be merged into a much later record:
      // that would resurrect a stale power/cadence value after the rider stopped.
      this.reset();
      if (more) {
        this.pending = {flags, fields};
        this.startedAt = now;
        return null;
      }
      return fields;
    }

    if (!this.pending) {
      if (more) {
        this.pending = {flags, fields};
        this.startedAt = now;
        return null;
      }
      return fields;
    }

    const pending = this.pending;
    if (sharesFields(pending.flags, flags)) {
      this.reset();
      if (more) {
        // The pending fragment was really a complete record from a console
        // that always leaves More Data set; emit it and buffer this next one.
        this.pending = {flags, fields};
        this.startedAt = now;
        return pending.fields;
      }
      // A complete record supersedes an unfinished fragment.
      return fields;
    }

    const mergedFields = {...pending.fields, ...fields};
    if (more) {
      this.pending = {flags: pending.flags | flags, fields: mergedFields};
      return null;
    }
    this.reset();
    return mergedFields;
  }
}

function sharesFields(a, b) {
  return (a & b & ~IBD_FLAG_MORE_DATA) !== 0;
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

function readUnsigned(data, offset, size, signed) {
  if (size === 1) {
    return data.readUInt8(offset);
  }
  if (size === 3) {
    return data.readUIntLE(offset, 3);
  }
  return signed ? data.readInt16LE(offset) : data.readUInt16LE(offset);
}
