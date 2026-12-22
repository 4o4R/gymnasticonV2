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

// ANT+ dedicated Bike Speed / Bike Cadence profiles
const SPEED_DEVICE_TYPE = 0x7b;
const CADENCE_DEVICE_TYPE = 0x7a;

// ANT+ Heart Rate Monitor profile
const HRM_DEVICE_TYPE = 0x78;
const HRM_PERIOD = 8070; // 8070/32768 ~4.06hz
const HRM_BROADCAST_INTERVAL = HRM_PERIOD / 32768; // seconds

// ANT+ Fitness Equipment (FE-C) profile
const FEC_DEVICE_TYPE = 0x11;
const FEC_PERIOD = 8192; // 8192/32768 4hz
const FEC_BROADCAST_INTERVAL = FEC_PERIOD / 32768; // seconds

const EVENT_TIME_SCALE = 1024; // ANT+ event times are in 1/1024 s units

const defaults = {
  deviceId: 21234,
  channel: 1,
  speedCadenceChannel: 2,
  hrChannel: 3,
  speedChannel: 4,
  cadenceChannel: 5,
  fecChannel: 6,
  hrmEnabled: true,
  splitSpeedCadenceEnabled: true,
  fecEnabled: true,
  hwVersion: 1,
  manufacturerId: 0xffff,
  modelNumber: 1,
  swRevSup: 0xff,
  swRevMain: 1,
  serialNumber: 1,
};

const FE_IDENTITY_DEFAULTS = {
  hwVersion: 1,
  manufacturerId: 0xffff,
  modelNumber: 1,
  swRevSup: 0xff,
  swRevMain: 1,
  serialNumber: 1,
};

function toInteger(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.trunc(n) : fallback;
}

function toFiniteOrZero(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function clampRound(value, min, max, fallback = 0) {
  const n = Number(value);
  if (!Number.isFinite(n)) {
    return fallback;
  }
  return Math.min(max, Math.max(min, Math.round(n)));
}

function mask16(value) {
  return toInteger(value) & 0xffff;
}

function le16(value) {
  const n = mask16(value);
  return [n & 0xff, (n >> 8) & 0xff];
}

function le24(value) {
  const n = Number(value);
  const v = Number.isFinite(n) ? Math.trunc(n) & 0xffffff : 0;
  return [v & 0xff, (v >> 8) & 0xff, (v >> 16) & 0xff];
}

function le32(value) {
  const n = Number(value);
  const v = Number.isFinite(n) ? Math.trunc(n) >>> 0 : 0;
  return [v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff];
}

function byte(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.trunc(n) & 0xff : fallback;
}

function identityPageBytes({page = 0x50, ...identity} = {}) {
  const info = {...FE_IDENTITY_DEFAULTS, ...identity};
  if (page === 0x51) {
    return [
      0x51,
      0xff,
      byte(info.swRevSup),
      byte(info.swRevMain),
      ...le32(info.serialNumber),
    ];
  }
  return [
    0x50,
    0xff,
    0xff,
    byte(info.hwVersion),
    ...le16(info.manufacturerId),
    ...le16(info.modelNumber),
  ];
}

/**
 * Build an ANT+ Bicycle Power data page 0x10 (8 bytes, no channel byte).
 * @param {object} [options]
 * @param {number} [options.eventCount] - 8-bit power event count
 * @param {number} [options.cadence] - instantaneous cadence in rpm
 * @param {number} [options.accumulatedPower] - accumulated power (16-bit counter)
 * @param {number} [options.power] - instantaneous power in watts
 * @returns {number[]} 8 data-page bytes
 */
export function buildPowerPage({eventCount = 0, cadence = 0, accumulatedPower = 0, power = 0} = {}) {
  return [
    0x10,
    byte(eventCount),
    0xff, // pedal power not used
    clampRound(cadence, 0, 0xff, 0),
    ...le16(accumulatedPower),
    ...le16(power),
  ];
}

/**
 * Build a Bicycle Power or FE-C common identity page (0x50 or 0x51).
 * @param {object} [options]
 * @param {number} [options.page] - 0x50 manufacturer info or 0x51 product info
 * @param {number} [options.hwVersion]
 * @param {number} [options.manufacturerId]
 * @param {number} [options.modelNumber]
 * @param {number} [options.swRevSup]
 * @param {number} [options.swRevMain]
 * @param {number} [options.serialNumber]
 * @returns {number[]} 8 data-page bytes
 */
export function buildFecIdentityPage(options = {}) {
  return identityPageBytes(options);
}

/**
 * Build an ANT+ Bicycle Power common identity page (0x50 / 0x51).
 * @param {object} [options] - same fields as buildFecIdentityPage
 * @returns {number[]} 8 data-page bytes
 */
export function buildPowerCommonPage(options = {}) {
  return identityPageBytes(options);
}

/**
 * Build an ANT+ Heart Rate Monitor data page 0 (8 bytes).
 * @param {object} [options]
 * @param {number} [options.operatingTime] - 24-bit operating time in 2 s units
 * @param {number} [options.beatEventTime] - 16-bit event time (1/1024 s)
 * @param {number} [options.beatCount] - 8-bit heart beat count
 * @param {number} [options.heartRate] - computed heart rate in bpm (0 = none)
 * @returns {number[]} 8 data-page bytes
 */
export function buildHrmPage({operatingTime = 0, beatEventTime = 0, beatCount = 0, heartRate = 0} = {}) {
  return [
    0x00,
    ...le24(operatingTime),
    ...le16(beatEventTime),
    byte(beatCount),
    clampRound(heartRate, 0, 0xff, 0),
  ];
}

/**
 * Build an ANT+ dedicated Bike Speed data page 0 (8 bytes).
 * @param {object} [options]
 * @param {number} [options.wheelEventTime] - 16-bit wheel event time (1/1024 s)
 * @param {number} [options.wheelRevolutions] - 16-bit cumulative wheel revolutions
 * @returns {number[]} 8 data-page bytes
 */
export function buildSplitSpeedPage({wheelEventTime = 0, wheelRevolutions = 0} = {}) {
  return [0x00, 0xff, 0xff, 0xff, ...le16(wheelEventTime), ...le16(wheelRevolutions)];
}

/**
 * Build an ANT+ dedicated Bike Cadence data page 0 (8 bytes).
 * @param {object} [options]
 * @param {number} [options.crankEventTime] - 16-bit crank event time (1/1024 s)
 * @param {number} [options.crankRevolutions] - 16-bit cumulative crank revolutions
 * @returns {number[]} 8 data-page bytes
 */
export function buildSplitCadencePage({crankEventTime = 0, crankRevolutions = 0} = {}) {
  return [0x00, 0xff, 0xff, 0xff, ...le16(crankEventTime), ...le16(crankRevolutions)];
}

/**
 * Build an ANT+ FE-C page 0x10 (General FE Data, 8 bytes).
 * @param {object} [options]
 * @param {number} [options.elapsedSeconds] - elapsed time in seconds
 * @param {number} [options.distanceMeters] - accumulated distance in metres
 * @param {number} [options.speedMps] - virtual speed in m/s
 * @param {number} [options.heartRate] - heart rate in bpm (0 = invalid)
 * @param {number} [options.equipmentType] - ANT+ equipment type (default 25 = trainer)
 * @returns {number[]} 8 data-page bytes
 */
export function buildFeGeneralPage({
  elapsedSeconds = 0,
  distanceMeters = 0,
  speedMps = 0,
  heartRate = 0,
  equipmentType = 0x19,
} = {}) {
  const elapsed = Math.max(0, toFiniteOrZero(elapsedSeconds));
  const distance = Math.max(0, toFiniteOrZero(distanceMeters));
  const hr = clampRound(heartRate, 0, 0xff, 0);
  const validHeartRate = hr >= 1;
  const equipmentByte = (byte(equipmentType, 0x19) & 0x1f) | 0x20; // virtual speed flag
  const speed = clampRound(toFiniteOrZero(speedMps) * 1000, 0, 0xffff, 0);
  const capState = 0x04 | 0x08 | 0x30 | (validHeartRate ? 0x01 : 0x00);
  return [
    0x10,
    equipmentByte,
    Math.floor(elapsed * 4) & 0xff,
    Math.floor(distance) & 0xff,
    ...le16(speed),
    validHeartRate ? hr : 0xff,
    capState,
  ];
}

/**
 * Build an ANT+ FE-C page 0x19 (Specific Trainer Data, 8 bytes).
 * @param {object} [options]
 * @param {number} [options.eventCount] - 8-bit trainer event count
 * @param {number} [options.cadence] - cadence in rpm (0xFF when invalid)
 * @param {number} [options.accumulatedPower] - accumulated power (16-bit counter)
 * @param {number} [options.power] - instantaneous power in watts (12-bit)
 * @param {number} [options.status] - trainer status nibble (0 = OK)
 * @param {number} [options.flags] - page flags (default 0x33)
 * @returns {number[]} 8 data-page bytes
 */
export function buildFeTrainerPage({
  eventCount = 0,
  cadence = 0,
  accumulatedPower = 0,
  power = 0,
  status = 0,
  flags = 0x33,
} = {}) {
  const cadenceByte = clampRound(cadence, 0, 0xff, 0xff);
  const power12 = clampRound(power, 0, 0x0fff, 0);
  const powerAndStatus = power12 | ((byte(status) & 0x0f) << 12);
  return [
    0x19,
    byte(eventCount),
    cadenceByte,
    ...le16(clampRound(accumulatedPower, 0, 0xffff, 0)),
    ...le16(powerAndStatus),
    byte(flags, 0x33),
  ];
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

function deriveDeviceId(baseId, offset) {
  // Device number 0 is the ANT wildcard, so skip it after wrapping.
  return ((baseId + offset) & 0xffff) || 1;
}

/**
 * Handles communication with apps (e.g. Zwift) and bike computers using
 * ANT+ channels for:
 *  - Bicycle Power profile (instantaneous cadence and power)
 *  - Bicycle Speed and Cadence profile (combined sensor)
 *  - Heart Rate Monitor profile
 *  - dedicated Bike Speed and Bike Cadence profiles
 *  - Fitness Equipment (FE-C) profile
 */
export class AntServer {
  /**
   * Create an AntServer instance.
   * @param {Ant.USBDevice} antStick - ANT+ device instance
   * @param {object} options
   * @param {number} options.channel - ANT+ channel for the power profile
   * @param {number} options.speedCadenceChannel - ANT+ channel for the combined speed and cadence profile
   * @param {number} options.deviceId - ANT+ device id of the power meter
   *   (other profiles use consecutive deviceId offsets)
   * @param {boolean} [options.hrmEnabled=true] - enable the Heart Rate Monitor profile
   * @param {boolean} [options.splitSpeedCadenceEnabled=true] - enable dedicated Bike Speed/Cadence profiles
   * @param {boolean} [options.fecEnabled=true] - enable the FE-C profile
   * @param {number} [options.hrChannel=3] - ANT+ channel for the Heart Rate profile
   * @param {number} [options.speedChannel=4] - ANT+ channel for the Bike Speed profile
   * @param {number} [options.cadenceChannel=5] - ANT+ channel for the Bike Cadence profile
   * @param {number} [options.fecChannel=6] - ANT+ channel for the FE-C profile
   * @param {number} [options.hwVersion=1] - common page hardware version
   * @param {number} [options.manufacturerId=0xffff] - common page manufacturer id
   * @param {number} [options.modelNumber=1] - common page model number
   * @param {number} [options.swRevSup=0xff] - common page supplementary software revision
   * @param {number} [options.swRevMain=1] - common page main software revision
   * @param {number} [options.serialNumber=1] - common page serial number
   */
  constructor(antStick, options = {}) {
    const opts = {...defaults};
    for (const [key, value] of Object.entries(options || {})) {
      if (value !== undefined) {
        opts[key] = value;
      }
    }
    opts.deviceId = resolveDeviceId(opts.deviceId);
    this.stick = antStick;
    this.deviceId = opts.deviceId;
    this.speedCadenceDeviceId = deriveDeviceId(opts.deviceId, 1);
    this.hrDeviceId = deriveDeviceId(opts.deviceId, 2);
    this.speedDeviceId = deriveDeviceId(opts.deviceId, 3);
    this.cadenceDeviceId = deriveDeviceId(opts.deviceId, 4);
    this.fecDeviceId = deriveDeviceId(opts.deviceId, 5);

    this.channel = opts.channel;
    this.speedCadenceChannel = opts.speedCadenceChannel;
    this.hrChannel = opts.hrChannel;
    this.speedChannel = opts.speedChannel;
    this.cadenceChannel = opts.cadenceChannel;
    this.fecChannel = opts.fecChannel;

    this.hrmEnabled = Boolean(opts.hrmEnabled);
    this.splitSpeedCadenceEnabled = Boolean(opts.splitSpeedCadenceEnabled);
    this.fecEnabled = Boolean(opts.fecEnabled);

    this.identity = {
      hwVersion: opts.hwVersion,
      manufacturerId: opts.manufacturerId,
      modelNumber: opts.modelNumber,
      swRevSup: opts.swRevSup,
      swRevMain: opts.swRevMain,
      serialNumber: opts.serialNumber,
    };

    // Broadcast at each channel's period; the first tick fires immediately so
    // a head unit sees data right away instead of after one full interval.
    this.broadcastInterval = new Timer(PWR_BROADCAST_INTERVAL, { immediate: true });
    this.speedCadenceInterval = new Timer(SPD_CAD_BROADCAST_INTERVAL, { immediate: true });
    this.hrmInterval = this.hrmEnabled ? new Timer(HRM_BROADCAST_INTERVAL, { immediate: true }) : null;
    this.fecInterval = this.fecEnabled ? new Timer(FEC_BROADCAST_INTERVAL, { immediate: true }) : null;

    this.eventCount = 0;
    this.powerPageCount = 0;
    this.accumulatedPower = 0;

    this.heartRate = 0;
    this.hrmOperatingTime = 0;
    this.hrmOperatingTimeAccumulator = 0;
    this.hrmBeatEventTime = 0;
    this.hrmBeatCount = 0;
    this.hrmBeatAccumulator = 0;
    this.hrmElapsedSeconds = 0;

    this.fecTickCount = 0;
    this.fecEventCount = 0;

    this.power = 0;
    this.cadence = 0;
    this.speed = 0;
    this.distanceMeters = 0;
    this.elapsedSeconds = 0;
    this.speedCadence = toSpeedCadenceFields();

    this.broadcastInterval.on('timeout', this.onBroadcastInterval.bind(this));
    this.speedCadenceInterval.on('timeout', this.onSpeedCadenceInterval.bind(this));
    if (this.hrmInterval) {
      this.hrmInterval.on('timeout', this.onHrmInterval.bind(this));
    }
    if (this.fecInterval) {
      this.fecInterval.on('timeout', this.onFecInterval.bind(this));
    }

    this._isRunning = false;
  }

  get heartRateDeviceId() {
    return this.hrDeviceId;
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
    if (this.hrmEnabled) {
      messages.push(...openChannelMessages(this.hrChannel, this.hrDeviceId, HRM_DEVICE_TYPE, HRM_PERIOD));
    }
    if (this.splitSpeedCadenceEnabled) {
      messages.push(...openChannelMessages(this.speedChannel, this.speedDeviceId, SPEED_DEVICE_TYPE, SPD_CAD_PERIOD));
      messages.push(...openChannelMessages(this.cadenceChannel, this.cadenceDeviceId, CADENCE_DEVICE_TYPE, SPD_CAD_PERIOD));
    }
    if (this.fecEnabled) {
      messages.push(...openChannelMessages(this.fecChannel, this.fecDeviceId, FEC_DEVICE_TYPE, FEC_PERIOD));
    }
    debuglog(`ANT+ server start [power deviceId=${deviceId} channel=${channel}] [speed/cadence deviceId=${speedCadenceDeviceId} channel=${speedCadenceChannel}] [hrm=${this.hrmEnabled} splitSc=${this.splitSpeedCadenceEnabled} fec=${this.fecEnabled}]`);
    for (let m of messages) {
      stick.write(m);
    }
    this.broadcastInterval.reset();
    this.speedCadenceInterval.reset();
    if (this.hrmInterval) {
      this.hrmInterval.reset();
    }
    if (this.fecInterval) {
      this.fecInterval.reset();
    }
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
    this.broadcastInterval.cancel();
    this.speedCadenceInterval.cancel();
    if (this.hrmInterval) {
      this.hrmInterval.cancel();
    }
    if (this.fecInterval) {
      this.fecInterval.cancel();
    }
    const channels = [this.channel, this.speedCadenceChannel];
    if (this.hrmEnabled) {
      channels.push(this.hrChannel);
    }
    if (this.splitSpeedCadenceEnabled) {
      channels.push(this.speedChannel, this.cadenceChannel);
    }
    if (this.fecEnabled) {
      channels.push(this.fecChannel);
    }
    for (const channel of channels) {
      this.stick.write(Ant.Messages.closeChannel(channel));
      this.stick.write(Ant.Messages.unassignChannel(channel));
    }
    this._isRunning = false;
  }

  /**
   * Update instantaneous power and cadence, plus cumulative crank and wheel data.
   * @param {object} [measurement]
   * @param {number} measurement.power - power in watts
   * @param {number} measurement.cadence - cadence in rpm
   * @param {object} [measurement.crank] - last crank event
   * @param {number} measurement.crank.revolutions - cumulative crank revolutions
   * @param {number} measurement.crank.timestamp - time of last crank event (seconds)
   * @param {object} [measurement.wheel] - last wheel event
   * @param {number} measurement.wheel.revolutions - cumulative wheel revolutions
   * @param {number} measurement.wheel.timestamp - time of last wheel event (seconds)
   * @param {number} [measurement.speed=0] - virtual speed in m/s (FE-C)
   * @param {number} [measurement.distanceMeters=0] - accumulated distance in metres (FE-C)
   * @param {number} [measurement.elapsedSeconds=0] - elapsed time in seconds (FE-C)
   */
  updateMeasurement({power, cadence, crank, wheel, speed = 0, distanceMeters = 0, elapsedSeconds = 0} = {}) {
    this.power = power;
    this.cadence = cadence;
    this.speed = toFiniteOrZero(speed);
    this.distanceMeters = toFiniteOrZero(distanceMeters);
    this.elapsedSeconds = toFiniteOrZero(elapsedSeconds);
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
   * Update the heart rate used by the HRM and FE-C profiles.
   * @param {number} hr - heart rate in bpm (clamped to 0..255)
   */
  updateHeartRate(hr) {
    const value = Number(hr);
    this.heartRate = Number.isFinite(value) && value > 0 ? Math.min(0xff, Math.round(value)) : 0;
  }

  /**
   * Broadcast instantaneous power and cadence, with periodic common pages.
   */
  onBroadcastInterval() {
    const {stick, channel, power, cadence} = this;
    this.accumulatedPower = (this.accumulatedPower + toFiniteOrZero(power)) & 0xffff;
    this.powerPageCount++;
    let page;
    if (this.powerPageCount % 130 === 0) {
      page = buildPowerCommonPage({page: 0x51, ...this.identity});
    } else if (this.powerPageCount % 65 === 0) {
      page = buildPowerCommonPage({page: 0x50, ...this.identity});
    } else {
      page = buildPowerPage({
        eventCount: this.eventCount,
        cadence,
        accumulatedPower: this.accumulatedPower,
        power,
      });
    }
    const message = Ant.Messages.broadcastData([channel, ...page]);
    debuglog(`ANT+ broadcast power page=0x${page[0].toString(16)} power=${power}W cadence=${cadence}rpm accumulatedPower=${this.accumulatedPower}W eventCount=${this.eventCount} message=${message.toString('hex')}`);
    stick.write(message);
    this.eventCount++;
    this.eventCount &= 0xff;
  }

  /**
   * Broadcast cumulative crank and wheel revolutions (combined speed and
   * cadence data page: no page number byte, four little-endian 16-bit fields),
   * plus the dedicated Bike Speed/Cadence profiles when enabled.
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
    if (!this.splitSpeedCadenceEnabled) {
      return;
    }
    const speedPage = buildSplitSpeedPage({wheelEventTime, wheelRevolutions});
    const cadencePage = buildSplitCadencePage({crankEventTime, crankRevolutions});
    stick.write(Ant.Messages.broadcastData([this.speedChannel, ...speedPage]));
    stick.write(Ant.Messages.broadcastData([this.cadenceChannel, ...cadencePage]));
    debuglog(`ANT+ broadcast split speed/cadence speedChannel=${this.speedChannel} cadenceChannel=${this.cadenceChannel}`);
  }

  /**
   * Broadcast an ANT+ Heart Rate Monitor page.
   */
  onHrmInterval() {
    const tickStart = this.hrmElapsedSeconds;
    this.hrmElapsedSeconds += HRM_BROADCAST_INTERVAL;
    this.hrmOperatingTimeAccumulator += HRM_BROADCAST_INTERVAL;
    if (this.hrmOperatingTimeAccumulator >= 2) {
      const units = Math.floor(this.hrmOperatingTimeAccumulator / 2);
      this.hrmOperatingTimeAccumulator -= units * 2;
      this.hrmOperatingTime = (this.hrmOperatingTime + units) & 0xffffff;
    }
    if (this.heartRate > 0) {
      const beatsThisTick = (this.heartRate * HRM_BROADCAST_INTERVAL) / 60;
      const before = this.hrmBeatAccumulator;
      const after = before + beatsThisTick;
      const newBeats = Math.floor(after) - Math.floor(before);
      if (newBeats > 0) {
        // Stamp the most recent beat at its interpolated time within this tick.
        const lastBeatNumber = Math.floor(after);
        const fraction = beatsThisTick > 0
          ? (lastBeatNumber - before) / beatsThisTick
          : 1;
        const beatTime = tickStart + Math.min(1, Math.max(0, fraction)) * HRM_BROADCAST_INTERVAL;
        this.hrmBeatEventTime = Math.round(beatTime * EVENT_TIME_SCALE) & 0xffff;
        this.hrmBeatCount = (this.hrmBeatCount + newBeats) & 0xff;
      }
      this.hrmBeatAccumulator = after - newBeats;
    }
    const page = buildHrmPage({
      operatingTime: this.hrmOperatingTime,
      beatEventTime: this.hrmBeatEventTime,
      beatCount: this.hrmBeatCount,
      heartRate: this.heartRate,
    });
    const message = Ant.Messages.broadcastData([this.hrChannel, ...page]);
    debuglog(`ANT+ broadcast hrm hr=${this.heartRate} beatCount=${this.hrmBeatCount} beatEventTime=${this.hrmBeatEventTime}`);
    this.stick.write(message);
  }

  /**
   * Broadcast an ANT+ FE-C page (alternating general/trainer data with
   * occasional common identity pages).
   */
  onFecInterval() {
    this.fecTickCount++;
    const tick = this.fecTickCount;
    let page;
    if (tick % 128 === 0) {
      page = buildFecIdentityPage({page: 0x51, ...this.identity});
    } else if (tick % 64 === 0) {
      page = buildFecIdentityPage({page: 0x50, ...this.identity});
    } else if (tick % 2 === 0) {
      page = buildFeGeneralPage({
        elapsedSeconds: this.elapsedSeconds,
        distanceMeters: this.distanceMeters,
        speedMps: this.speed,
        heartRate: this.heartRate,
      });
    } else {
      page = buildFeTrainerPage({
        eventCount: this.fecEventCount,
        cadence: this.cadence,
        accumulatedPower: this.accumulatedPower,
        power: this.power,
      });
      this.fecEventCount = (this.fecEventCount + 1) & 0xff;
    }
    const message = Ant.Messages.broadcastData([this.fecChannel, ...page]);
    debuglog(`ANT+ broadcast fec page=0x${page[0].toString(16)} tick=${tick}`);
    this.stick.write(message);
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
