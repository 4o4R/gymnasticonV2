import {Timer} from '../../util/timer.js';
import {loadDependency, toDefaultExport} from '../../util/optional-deps.js';

const antModule = loadDependency('gd-ant-plus', '../../../stubs/gd-ant-plus.cjs', import.meta);
const Ant = toDefaultExport(antModule);
const debugModule = loadDependency('debug', '../../../stubs/debug.cjs', import.meta);
const debuglog = toDefaultExport(debugModule)('gym:servers:ant');

const RF_CHANNEL = 57; // 2457 MHz (ANT+ managed network frequency)
const TRANSMISSION_TYPE = 1; // ANT+ independent channel

// ANT+ Bicycle Power profile
const PWR_DEVICE_TYPE = 0x0b; // power meter
const PWR_PERIOD = 8182; // 8182/32768 ~4hz
const PWR_BROADCAST_INTERVAL = PWR_PERIOD / 32768; // seconds

// ANT+ Bicycle Speed and Cadence (combined sensor) profile
const SPD_CAD_DEVICE_TYPE = 0x79; // combined bike speed and cadence sensor
const SPD_CAD_PERIOD = 8086; // 8086/32768 ~4hz
const SPD_CAD_BROADCAST_INTERVAL = SPD_CAD_PERIOD / 32768; // seconds

const EVENT_TIME_SCALE = 1024; // ANT+ event times are in 1/1024 s units

const defaults = {
  deviceId: 21234,
  channel: 1,
  speedCadenceChannel: 2,
}

/**
 * Convert the app's crank/wheel snapshots into the four 16-bit fields of an
 * ANT+ combined Speed and Cadence data page.
 *
 * Teaching note: the app keeps "last event" timestamps in SECONDS (matching
 * monotonicSeconds()), while ANT+ wants 1/1024 s ticks rolling over at 16 bits.
 * Revolution counts also roll over at 16 bits on ANT+.
 *
 * @param {object} [crank] - {revolutions, timestamp (seconds)}
 * @param {object} [wheel] - {revolutions, timestamp (seconds)}
 * @returns {{crankEventTime: number, crankRevolutions: number, wheelEventTime: number, wheelRevolutions: number}}
 */
export function toSpeedCadenceFields(crank, wheel) {
  const eventTime = (seconds) => (Number.isFinite(seconds) ? Math.round(seconds * EVENT_TIME_SCALE) : 0) & 0xffff;
  const count = (revolutions) => (Number.isFinite(revolutions) ? Math.floor(revolutions) : 0) & 0xffff;
  return {
    crankEventTime: eventTime(crank?.timestamp),
    crankRevolutions: count(crank?.revolutions),
    wheelEventTime: eventTime(wheel?.timestamp),
    wheelRevolutions: count(wheel?.revolutions),
  };
}

/**
 * Handles communication with apps (e.g. Zwift) and bike computers using two
 * ANT+ channels:
 *  - Bicycle Power profile (instantaneous cadence and power)
 *  - Bicycle Speed and Cadence profile (cumulative wheel/crank revolutions)
 */
export class AntServer {
  /**
    * Create an AntServer instance.
    * @param {Ant.USBDevice} antStick - ANT+ device instance
    * @param {object} options
    * @param {number} options.channel - ANT+ channel for the power profile
    * @param {number} options.speedCadenceChannel - ANT+ channel for the speed and cadence profile
    * @param {number} options.deviceId - ANT+ device id of the power meter
    *   (the speed and cadence sensor uses deviceId + 1)
    */
  constructor(antStick, options = {}) {
    const opts = {...defaults, ...options};
    opts.deviceId = resolveDeviceId(opts.deviceId);
    this.stick = antStick;
    this.deviceId = opts.deviceId;
    // Teaching note: give the speed sensor its own id so head units list two
    // distinct sensors. Device number 0 is the ANT wildcard, so skip it.
    this.speedCadenceDeviceId = ((opts.deviceId + 1) & 0xffff) || 1;

    // Broadcast at each channel's period; the first tick fires immediately so
    // a head unit sees data right away instead of after one full interval.
    this.broadcastInterval = new Timer(PWR_BROADCAST_INTERVAL, { immediate: true });
    this.speedCadenceInterval = new Timer(SPD_CAD_BROADCAST_INTERVAL, { immediate: true });

    this.eventCount = 0;
    this.accumulatedPower = 0;
    this.channel = opts.channel;
    this.speedCadenceChannel = opts.speedCadenceChannel;

    this.power = 0;
    this.cadence = 0;
    this.speedCadence = toSpeedCadenceFields();

    this.broadcastInterval.on('timeout', this.onBroadcastInterval.bind(this));
    this.speedCadenceInterval.on('timeout', this.onSpeedCadenceInterval.bind(this));

    this._isRunning = false;
  }
  /**
   * Start the ANT+ server (setup channels and start broadcasting).
   */
  start() {
    if (this._isRunning) {
      return;
    }
    const {stick, channel, deviceId, speedCadenceChannel, speedCadenceDeviceId} = this;
    const messages = [
      ...openChannelMessages(channel, deviceId, PWR_DEVICE_TYPE, PWR_PERIOD),
      ...openChannelMessages(speedCadenceChannel, speedCadenceDeviceId, SPD_CAD_DEVICE_TYPE, SPD_CAD_PERIOD),
    ];
    debuglog(`ANT+ server start [power deviceId=${deviceId} channel=${channel}] [speed/cadence deviceId=${speedCadenceDeviceId} channel=${speedCadenceChannel}]`);
    for (let m of messages) {
      stick.write(m);
    }
    this.broadcastInterval.reset();
    this.speedCadenceInterval.reset();
    this._isRunning = true;
  }

  get isRunning() {
    return this._isRunning;
  }

  /**
   * Stop the ANT+ server (stop broadcasting and unassign channels).
   */
  stop() {
    if (!this._isRunning) {
      return;
    }
    const {stick, channel, speedCadenceChannel} = this;
    this.broadcastInterval.cancel();
    this.speedCadenceInterval.cancel();
    const messages = [
      Ant.Messages.closeChannel(channel),
      Ant.Messages.unassignChannel(channel),
      Ant.Messages.closeChannel(speedCadenceChannel),
      Ant.Messages.unassignChannel(speedCadenceChannel),
    ];
    for (let m of messages) {
      stick.write(m);
    }
    this._isRunning = false;
  }

  /**
   * Update instantaneous power and cadence, plus cumulative crank and wheel data.
   * @param {object} measurement
   * @param {number} measurement.power - power in watts
   * @param {number} measurement.cadence - cadence in rpm
   * @param {object} [measurement.crank] - last crank event
   * @param {number} measurement.crank.revolutions - cumulative crank revolutions
   * @param {number} measurement.crank.timestamp - time of last crank event (seconds)
   * @param {object} [measurement.wheel] - last wheel event
   * @param {number} measurement.wheel.revolutions - cumulative wheel revolutions
   * @param {number} measurement.wheel.timestamp - time of last wheel event (seconds)
   */
  updateMeasurement({ power, cadence, crank, wheel }) {
    this.power = power;
    this.cadence = cadence;
    if (crank || wheel) {
      const next = toSpeedCadenceFields(crank, wheel);
      // Keep the previous values for whichever snapshot was not supplied.
      this.speedCadence = {
        crankEventTime: crank ? next.crankEventTime : this.speedCadence.crankEventTime,
        crankRevolutions: crank ? next.crankRevolutions : this.speedCadence.crankRevolutions,
        wheelEventTime: wheel ? next.wheelEventTime : this.speedCadence.wheelEventTime,
        wheelRevolutions: wheel ? next.wheelRevolutions : this.speedCadence.wheelRevolutions,
      };
    }
  }

  /**
   * Broadcast instantaneous power and cadence.
   */
  onBroadcastInterval() {
    const {stick, channel, power, cadence} = this;
    this.accumulatedPower += power;
    this.accumulatedPower &= 0xffff;
    const data = [
      channel,
      0x10, // power only
      this.eventCount,
      0xff, // pedal power not used
      cadence,
      ...Ant.Messages.intToLEHexArray(this.accumulatedPower, 2),
      ...Ant.Messages.intToLEHexArray(power, 2),
    ];
    const message = Ant.Messages.broadcastData(data);
    debuglog(`ANT+ broadcast power=${power}W cadence=${cadence}rpm accumulatedPower=${this.accumulatedPower}W eventCount=${this.eventCount} message=${message.toString('hex')}`);
    stick.write(message);
    this.eventCount++;
    this.eventCount &= 0xff;
  }

  /**
   * Broadcast cumulative crank and wheel revolutions (combined speed and
   * cadence data page: no page number byte, four little-endian 16-bit fields).
   */
  onSpeedCadenceInterval() {
    const {stick, speedCadenceChannel} = this;
    const {crankEventTime, crankRevolutions, wheelEventTime, wheelRevolutions} = this.speedCadence;
    const data = [
      speedCadenceChannel,
      ...Ant.Messages.intToLEHexArray(crankEventTime, 2), // bike cadence event time
      ...Ant.Messages.intToLEHexArray(crankRevolutions, 2), // cumulative cadence revolution count
      ...Ant.Messages.intToLEHexArray(wheelEventTime, 2), // bike speed event time
      ...Ant.Messages.intToLEHexArray(wheelRevolutions, 2), // cumulative speed revolution count
    ];
    const message = Ant.Messages.broadcastData(data);
    debuglog(`ANT+ broadcast speed/cadence crankRevolutions=${crankRevolutions} crankEventTime=${crankEventTime} wheelRevolutions=${wheelRevolutions} wheelEventTime=${wheelEventTime} message=${message.toString('hex')}`);
    stick.write(message);
  }
}

/**
 * Turn a configured ANT+ device id into a usable number.
 *
 * Teaching note: configs written as {"antDeviceId": "34567"} (a numeric
 * string) were passed straight through before and broadcast as 34567. Coerce
 * them so existing head-unit pairings survive, and only fall back to the
 * default when the value is missing or not a valid 16-bit id.
 *
 * @param {*} value - configured id (number, numeric string, or undefined)
 * @returns {number} device id in 1..65535
 */
export function resolveDeviceId(value) {
  if (value === undefined || value === null || value === '') {
    return defaults.deviceId;
  }
  if (typeof value !== 'number' && typeof value !== 'string') {
    console.warn(`[gym-ant] invalid ANT+ device id type ${typeof value}. Using ${defaults.deviceId}.`);
    return defaults.deviceId;
  }
  const id = Number(value);
  if (Number.isInteger(id) && id >= 1 && id <= 0xffff) {
    return id;
  }
  console.warn(`[gym-ant] invalid ANT+ device id ${JSON.stringify(value)}; using ${defaults.deviceId}`);
  return defaults.deviceId;
}

function openChannelMessages(channel, deviceId, deviceType, period) {
  return [
    Ant.Messages.assignChannel(channel, 'transmit'),
    Ant.Messages.setDevice(channel, deviceId, deviceType, TRANSMISSION_TYPE),
    Ant.Messages.setFrequency(channel, RF_CHANNEL),
    Ant.Messages.setPeriod(channel, period),
    Ant.Messages.openChannel(channel),
  ];
}
