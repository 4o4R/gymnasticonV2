import {EventEmitter} from 'events';
import {Timer} from '../util/timer.js';
import util from 'util';
import {loadDependency, toDefaultExport} from '../util/optional-deps.js';

/**
 * Cadence and Power are both direct values returned by the bike.
 * Resistance, on the otherhand, is a raw value returned from the bike to the
 * Tablet, and doesn't necessarily add value for our use case. However, we are
 * choosing to poll for it to allow for a usecase where Gymnasticon provides
 * the polling, with the bike Tx split to the Tablet as well.
 */
const MEASUREMENTS_HEX_ENUM = {
  CADENCE: Buffer.from("f6f54136", 'hex'),
  POWER: Buffer.from("f6f54439", 'hex'),
  RESISTANCE: Buffer.from("f6f54a3f", 'hex')
}
const PACKET_DELIMITER = Buffer.from('f6', 'hex');
const PELOTON_RESPONSE_HEADER = 0xf1;
const PELOTON_TERMINATOR = 0xf6;
const PELOTON_ASCII_ZERO = 0x30;
const PELOTON_ASCII_NINE = 0x39;
const PELOTON_MAX_DIGITS = 10;
const POLL_RATE = 100;
const STATS_TIMEOUT = 1.0;
const CSC_FLAG_CRANK_PRESENT = 1 << 1; // Cycling Speed & Cadence bitfield for “crank data included”.
const CRANK_TIME_SCALE = 1024; // Spec: timestamps are expressed in 1/1024 second units.
const CRANK_TIME_WRAP = 0x10000; // 16-bit event time wraps every ~64 seconds.

const serialPortModule = loadDependency('serialport', '../../stubs/serialport.cjs', import.meta);
const SerialPort = toDefaultExport(serialPortModule);
const delimiterModule = loadDependency('@serialport/parser-delimiter', '../../stubs/parser-delimiter.cjs', import.meta);
const Delimiter = toDefaultExport(delimiterModule);
const debugModule = loadDependency('debug', '../../stubs/debug.cjs', import.meta);
const debugFactory = toDefaultExport(debugModule);
const debuglog = debugFactory('gym:bikes:peloton');
const tracelog = debugFactory('gym:bikes:peloton:trace');

export class PelotonBikeClient extends EventEmitter {
  /**
   * Create a PelotonBikeClient instance.
   * @param {string} path - device path to usb serial device
   * @param {object} [options]
   * @param {number} [options.statsTimeout=1] - seconds before one silent metric resets to zero
   * @param {function} [options.SerialPort] - injectable SerialPort constructor (tests)
   * @param {function} [options.Delimiter] - injectable delimiter parser constructor (tests)
   * @param {function} [options.now] - millisecond clock (tests)
   */
  constructor(path, options = {}) {
    super();
    this.path = path;
    this.SerialPort = options.SerialPort || SerialPort;
    this.Delimiter = options.Delimiter || Delimiter;
    this.now = typeof options.now === 'function' ? options.now : () => Date.now();
    this.statsTimeoutSeconds = Number.isFinite(options.statsTimeout) && options.statsTimeout > 0
      ? options.statsTimeout
      : STATS_TIMEOUT;
    this.state = 'disconnected';
    this.connectionAttempt = null;

    this.onStatsUpdate = this.onStatsUpdate.bind(this);
    this.onSerialMessage = this.onSerialMessage.bind(this);
    this.onSerialClose = this.onSerialClose.bind(this);
    this.onSerialError = this.onSerialError.bind(this);
    this.onPowerTimeout = this.onPowerTimeout.bind(this);
    this.onCadenceTimeout = this.onCadenceTimeout.bind(this);
    this.pollMetric = this.pollMetric.bind(this);

    // initial stats
    this.power = 0;
    this.cadence = 0;
    this.resistance = undefined;

    // Reset each metric independently when its replies stop.
    this.powerTimeout = new Timer(this.statsTimeoutSeconds, {repeats: false});
    this.powerTimeout.on('timeout', this.onPowerTimeout);
    this.cadenceTimeout = new Timer(this.statsTimeoutSeconds, {repeats: false});
    this.cadenceTimeout.on('timeout', this.onCadenceTimeout);

    // Let's collect interval handles for cancellation
    this.intervalHandles = new Map();
    this.serialFailureOperation = null;
    this.nextMetric = 0;

    // Track CSC crank metadata so we can generate spec-compliant measurements
    // that downstream consumers (or future Gymnasticon features) can reuse
    // without reverse-engineering Peloton’s private packets.
    this.crankState = {
      revolutions: 0, // Floating-point accumulator so we can wrap cleanly at 16 bits.
      eventTime: 0,   // 16-bit timer expressed in 1/1024 second increments.
      lastSampleMs: null // Wall-clock reference to compute elapsed time between samples.
    };
  }

  async connect() {
    if (this.state === 'connected' || this.state === 'connecting' || this.state === 'disconnecting') {
      throw new Error('Already connected');
    }

    const attempt = {cancelled: false, generation: (this.connectionGeneration = (this.connectionGeneration || 0) + 1)};
    this.connectionAttempt = attempt;
    this.state = 'connecting';
    const port = new this.SerialPort(this.path, {baudRate: 19200, autoOpen: false});
    this._port = port;
    port.on('error', this.onSerialError);
    const open = util.promisify(port.open.bind(port));
    try {
      await open();
    } catch (error) {
      if (this._port === port && this.connectionAttempt === attempt) {
        this._port = null;
        this.state = 'disconnected';
        this.connectionAttempt = null;
      }
      port.removeListener('error', this.onSerialError);
      throw error;
    }
    if (attempt.cancelled || this.connectionAttempt !== attempt) {
      // A newer connection may already be running; only clean up this late port.
      await this.closePort(port);
      if (this._port === port) this._port = null;
      if (this.connectionAttempt === attempt) {
        this.connectionAttempt = null;
        this.state = 'disconnected';
      }
      throw new Error('Peloton connection cancelled');
    }
    tracelog("Serial Opened");
    port.on('close', this.onSerialClose);
    this._parser = port.pipe(new this.Delimiter({ delimiter: PACKET_DELIMITER }));
    if (this._parser && typeof this._parser.on === 'function') {
      this._parser.on('data', this.onSerialMessage);
      this._parser.on('error', this.onSerialError);
    }

    this.state = 'connected';

    // Begin sending polling requests to the Peloton bike
    this.intervalHandles.set('poll', setInterval(this.pollMetric, POLL_RATE, port));
    tracelog("Serial Connected");
  }

  async closePort(port) {
    if (!port) return;
    port.removeListener('close', this.onSerialClose);
    port.removeListener('error', this.onSerialError);
    // SerialPort emits a late 'error' event for an in-flight failed write
    // after we detach our handler; without a listener EventEmitter throws and
    // terminates the whole process. The port is discarded here, so keep a sink.
    if (typeof port.on === 'function') {
      port.on('error', ignoreSerialError);
    }
    try {
      await new Promise((resolve) => port.close(resolve));
    } catch (err) {
      debuglog('error closing Peloton serial port', err.message);
    }
  }

  stopTimers() {
    const poll = this.intervalHandles.get('poll');
    if (poll !== undefined) {
      clearInterval(poll);
      this.intervalHandles.delete('poll');
    }
    this.powerTimeout.cancel();
    this.cadenceTimeout.cancel();
  }

  /**
   * Close the serial port and stop polling so the app can tear the bike down
   * on shutdown or reconnect without leaving the device open and a timer running.
   */
  async disconnect() {
    if (this.state === 'disconnected' || this.state === 'disconnecting') {
      return;
    }
    const wasConnected = this.state === 'connected';
    const attempt = this.connectionAttempt;
    this.connectionAttempt = null;
    if (attempt) attempt.cancelled = true;
    this.state = 'disconnecting';
    this.stopTimers();
    const address = this.address;
    const port = this._port;
    this._port = null;
    const parser = this._parser;
    this._parser = null;
    if (parser) {
      parser.removeListener('data', this.onSerialMessage);
      parser.removeListener('error', this.onSerialError);
    }
    if (port) {
      if (typeof port.isOpen !== 'boolean' || port.isOpen) {
        await this.closePort(port);
      } else {
        port.removeListener('close', this.onSerialClose);
        port.removeListener('error', this.onSerialError);
      }
    }
    if (this.state !== 'disconnecting') {
      // A newer connection took over while this close was pending.
      return;
    }
    this.state = 'disconnected';
    if (wasConnected) {
      this.emit('disconnect', {address});
    }
  }

  /**
   * Get the bike's MAC address.
   * @returns {string} mac address
   */
  get address() {
    return this._port?.path || this.path;
  }

  /**
   * @private
   */
  onStatsUpdate() {
    const {power, cadence} = this;
    
    // Emit both power and CSC data
    this.emit('stats', {
        power, 
        cadence,
        cscMeasurement: this.formatCSCMeasurement(cadence)
    });
  }

  formatCSCMeasurement(cadence) {
    const safeCadence = Number.isFinite(cadence) ? Math.max(0, cadence) : 0;
    const nowMs = this.now();

    // Initialize the reference timestamp the very first time we are called so
    // that subsequent updates can compute a meaningful delta.
    if (this.crankState.lastSampleMs === null) {
      this.crankState.lastSampleMs = nowMs;
    }

    const deltaSeconds = Math.max(0, (nowMs - this.crankState.lastSampleMs) / 1000);
    this.crankState.lastSampleMs = nowMs;

    if (safeCadence > 0 && deltaSeconds > 0) {
      const crankRevolutionsDelta = (safeCadence / 60) * deltaSeconds;
      this.crankState.revolutions = (this.crankState.revolutions + crankRevolutionsDelta) % CRANK_TIME_WRAP;
      const crankTimeDelta = Math.round(deltaSeconds * CRANK_TIME_SCALE) % CRANK_TIME_WRAP;
      this.crankState.eventTime = (this.crankState.eventTime + crankTimeDelta) % CRANK_TIME_WRAP;
    }

    const flags = safeCadence > 0 ? CSC_FLAG_CRANK_PRESENT : 0;
    if (flags === 0) {
      // When cadence drops to zero we broadcast a single-byte frame (flags only)
      // to indicate “no movement”.  Downstream BLE stacks treat this exactly the
      // same as native sensors that temporarily withhold crank fields.
      return Buffer.from([0x00]);
    }

    const buffer = Buffer.alloc(5); // 1 byte flags + 4 bytes crank data.
    buffer.writeUInt8(flags, 0);
    buffer.writeUInt16LE(Math.floor(this.crankState.revolutions) & 0xffff, 1);
    buffer.writeUInt16LE(this.crankState.eventTime & 0xffff, 3);
    return buffer;
  }
  onSerialMessage(data) {
    tracelog("RECV: ", data);
    if (!validatePelotonFrame(data)) {
      debuglog('Ignoring malformed Peloton frame', data?.length ?? 0);
      return;
    }
    const type = data[1];
    const byteCount = data[2];
    switch(type) {
      case 65: { // Cadence
        const cadence = decodePeloton(data, byteCount, false);
        if (!Number.isFinite(cadence) || cadence < 0) {
          debuglog('Ignoring invalid Peloton cadence frame');
          return;
        }
        this.cadence = cadence;
        this.cadenceTimeout.reset();
        this.onStatsUpdate();
        return;
      }
      case 68: { // Power
        const power = decodePeloton(data, byteCount, true);
        if (!Number.isFinite(power) || power < 0) {
          debuglog('Ignoring invalid Peloton power frame');
          return;
        }
        this.power = power;
        this.powerTimeout.reset();
        this.onStatsUpdate();
        return;
      }
      case 74: { // Resistance
        const resistance = decodePeloton(data, byteCount, false);
        if (Number.isFinite(resistance)) {
          this.resistance = resistance;
          debuglog('Peloton resistance', resistance);
        }
        return;
      }
      default:
        debuglog("Unrecognized Message Type: ", type);
        return;
      }
  }

  onSerialFailure(reason, error) {
    if (this.state === 'disconnected' || this.state === 'disconnecting') {
      return;
    }
    if (this.serialFailureOperation) {
      return;
    }
    const wasConnected = this.state === 'connected';
    const generation = this.connectionGeneration;
    const address = this.address;
    debuglog(`Peloton serial ${reason}; reconnecting`, error?.message || '');
    const port = this._port;
    this._port = null;
    const parser = this._parser;
    this._parser = null;
    const attempt = this.connectionAttempt;
    this.connectionAttempt = null;
    if (attempt) attempt.cancelled = true;
    this.state = 'disconnected';
    this.stopTimers();
    if (parser) {
      parser.removeListener('data', this.onSerialMessage);
      parser.removeListener('error', this.onSerialError);
    }
    const closeOperation = port ? this.closePort(port) : Promise.resolve();
    const operation = closeOperation.catch(() => {}).then(() => {
      if (this.serialFailureOperation === operation) {
        this.serialFailureOperation = null;
      }
      if (!wasConnected || this.connectionGeneration !== generation || this.state !== 'disconnected') {
        return;
      }
      this.emit('disconnect', {address});
    });
    this.serialFailureOperation = operation;
  }

  onSerialError(error) {
    this.onSerialFailure('error', error);
  }

  onSerialClose() {
    this.onSerialFailure('closed');
  }

  onPowerTimeout() {
    if (this.power !== 0) {
      this.power = 0;
      tracelog('Power timeout exceeded');
      this.onStatsUpdate();
    }
  }

  onCadenceTimeout() {
    if (this.cadence !== 0) {
      this.cadence = 0;
      tracelog('Cadence timeout exceeded');
      this.onStatsUpdate();
    }
  }

  pollMetric(port) {
    if (this.state !== 'connected' || !port) {
      return;
    }
    let metric = Object.keys(MEASUREMENTS_HEX_ENUM)[this.nextMetric];

    // Teaching note: never throw inside the serial write callback - an
    // uncaught exception there kills the whole process. Surface the failure
    // as a disconnect so the app's reconnect loop can take over.
    port.write(MEASUREMENTS_HEX_ENUM[metric], (err) => {
      if (err) {
        debuglog('error requesting', metric, err.message);
        this.onSerialFailure('write', err);
      }
    });
    port.drain((err) => {
      if (err) {
        debuglog('error draining serial port', err.message);
        this.onSerialFailure('drain', err);
      }
    });

    if (this.nextMetric === Object.keys(MEASUREMENTS_HEX_ENUM).length -1) {
      this.nextMetric = 0;
    } else {
      this.nextMetric++;
    }
  }

}

function ignoreSerialError() {}

function inspectPelotonFrame(data) {
  if (!data || typeof data.length !== 'number' || data.length < 5) {
    return null;
  }
  if (data[0] !== PELOTON_RESPONSE_HEADER) {
    return null;
  }
  const byteCount = data[2];
  if (!Number.isInteger(byteCount) || byteCount < 1 || byteCount > PELOTON_MAX_DIGITS) {
    return null;
  }
  // The serial Delimiter parser strips the trailing 0xF6, but accept a raw
  // captured frame that still carries it so callers can validate both forms.
  let frameLength;
  if (data.length === byteCount + 4) {
    frameLength = data.length;
  } else if (data.length === byteCount + 5 && data[data.length - 1] === PELOTON_TERMINATOR) {
    frameLength = data.length - 1;
  } else {
    return null;
  }
  let checksum = 0;
  for (let i = 0; i < frameLength - 1; i++) {
    const byte = data[i];
    if (!Number.isInteger(byte) || byte < 0 || byte > 0xff) {
      return null;
    }
    checksum = (checksum + byte) & 0xff;
  }
  if (checksum !== data[frameLength - 1]) {
    return null;
  }
  for (let i = 3; i < 3 + byteCount; i++) {
    const digit = data[i];
    if (!Number.isInteger(digit) || digit < PELOTON_ASCII_ZERO || digit > PELOTON_ASCII_NINE) {
      return null;
    }
  }
  return {byteCount, frameLength};
}

/**
 * Validate Peloton response framing: F1 header, declared length, checksum
 * (low byte of the sum of all preceding bytes), and ASCII digits.
 * @param {Buffer} data - frame from the delimiter parser (without trailing F6)
 *   or a raw frame including the F6 terminator.
 * @returns {boolean} true when the frame is well formed.
 */
export function validatePelotonFrame(data) {
  return inspectPelotonFrame(data) !== null;
}

export function decodePeloton(bufferArray, byteLength, isPower) {
  const frame = inspectPelotonFrame(bufferArray);
  if (!frame || frame.byteCount !== byteLength) {
    debuglog("invalid frame while decoding");
    return;
  }
  let decimalPlace = 1;
  let precision = 0.0;
  let accumulator = 0;
  let iteratorOffset = 3;

  for (let iteratorTemp = iteratorOffset; iteratorTemp < iteratorOffset + byteLength; iteratorTemp++) {
    const rawByte = bufferArray[iteratorTemp];
    if (!Number.isInteger(rawByte)) {
      debuglog("invalid value detected (truncated frame): ", rawByte);
      return;
    }
    const offsetVal = rawByte - PELOTON_ASCII_ZERO;
    if (offsetVal < 0 || offsetVal > 9) {
      debuglog("invalid value detected: ", offsetVal);
      return;
    }

    if (!isPower || iteratorTemp != iteratorOffset) {
      accumulator += (offsetVal * decimalPlace);
      decimalPlace *= 10;
    } else {
      precision = decimalPlace * offsetVal / 10.0;
    }
  }

  return accumulator + precision;
}
