import {EventEmitter} from 'events'; // Base class so the client can emit measurement events.
import {performance} from 'perf_hooks';
import {scan, createAddressFilter} from '../util/ble-scan.js'; // Helper that performs BLE scans using noble.
import {tryMacAddress} from '../util/mac-address.js';
import {connectWithTimeout, disconnectPeripheral} from '../util/noble-wrapper.js';
import {loadDependency, toDefaultExport} from '../util/optional-deps.js'; // Optional dependency loader so we can swap in stubs.
import {estimatePower} from '../util/power-estimator.js'; // Shared helper for power estimation.
import {FTMS_SERVICE_UUID, INDOOR_BIKE_DATA_UUID, IndoorBikeDataAssembler} from './ftms-indoor-bike.js';

const debugModule = loadDependency('debug', '../../stubs/debug.cjs', import.meta); // Debug logging helper.
const debug = toDefaultExport(debugModule)('gym:bikes:ic8');

let NobleSingleton;
/**
 * Lazily resolve the noble dependency so CLI options (which import this file
 * early just to enumerate bike types) do not accidentally initialize the BLE
 * stack before we have pointed it at the correct adapter.  Waiting until
 * someone actually instantiates Ic8BikeClient keeps adapter override logic
 * working on Pi Zero dual-dongle setups.
 */
function resolveNoble() {
  if (!NobleSingleton) {
    const nobleModule = loadDependency('@abandonware/noble', '../../stubs/noble.cjs', import.meta);
    NobleSingleton = toDefaultExport(nobleModule);
  }
  return NobleSingleton;
}

const CSC_SERVICE_UUID = '1816'; // Cycling Speed and Cadence service for cadence data.
const CSC_MEASUREMENT_UUID = '2a5b'; // CSC Measurement characteristic.
const IC8_VENDOR_SERVICE_UUID = 'fff0'; // Vendor service that carries the custom resistance characteristic.
const WHEEL_CIRCUMFERENCE_DEFAULT_M = 2.1; // 28" wheel circumference used for CSC speed fallback.
const MAX_IC8_WHEEL_SPEED_MPS = 60; // Reject counter resets/wrap errors as implausible sprint speed.
const MAX_IC8_CADENCE_RPM = 300; // Reject counter resets/wrap errors as implausible cadence.

function normalizeUuid(uuid) { // Accept both 16-bit and full Bluetooth SIG base UUIDs.
  const text = String(uuid).toLowerCase();
  const match = text.match(/^0000([0-9a-f]{4})-0000-1000-8000-00805f9b34fb$/);
  return match ? match[1] : text;
}

export class Ic8BikeClient extends EventEmitter { // Schwinn IC8 / Bowflex C6 client that estimates power from cadence + resistance.
  constructor({ noble, log = console, config = {}, now = () => performance.now(), peripheral = null, address = null } = {}) {
    super();
    this.noble = noble || resolveNoble(); // Accept the shared noble instance from the App when provided; otherwise fall back to the lazy loader above.
    this.log = log; // Logger interface (console by default).
    this.config = config; // Optional calibration config for power estimation.
    this.now = now;
    this.targetAddress = address ?? config.ic8Address ?? null;
    this.matchesPeripheral = this.targetAddress
      ? createAddressFilter(this.targetAddress)
      : Ic8BikeClient.matchesAdvertisement;
    // Autodetect already matched a peripheral; reuse it instead of scanning again.
    this.preDiscoveredPeripheral = peripheral;
    this.indoorBikeDataAssembler = new IndoorBikeDataAssembler({now});
    this.lastCrank = undefined;
    this.lastCrankChangeAt = null;
    this.crankIntervalMs = 0;
    this.lastWheel = undefined;
    this.lastWheelChangeAt = null;
    this.wheelIntervalMs = 0;
    this.wheelSpeed = undefined;
    this.device = null; // Active noble peripheral once connected.
    this.connectionAttempt = null;
    this.characteristics = []; // Track subscribed characteristics so disconnect() can detach listeners.
    this.state = { rpm: 0, resistance: 0, watts: 0, speed: undefined }; // Track the latest cadence/resistance/power/speed values.
    this.nativePower = undefined; // Latest instantaneous power reported natively over FTMS (undefined when the console omits it).
    this.nativeCadence = undefined; // Latest instantaneous cadence reported natively over FTMS.
    this.ftmsSpeed = undefined; // Latest instantaneous speed reported natively over FTMS.
    this.nativePowerAt = null;
    this.nativeCadenceAt = null;
    this.nativeReceivedAt = null;
    this.onPeripheralDisconnectBound = this.onPeripheralDisconnect.bind(this); // Keep a stable ref so we can remove the listener cleanly.
  }

  static get label() { // Friendly identifier shown in logs and UI.
    return 'schwinn-ic8';
  }

  static matchesAdvertisement(peripheral) { // Heuristic used during autodetect to identify IC8/C6 bikes.
    const name = (peripheral?.advertisement?.localName || '').toLowerCase();
    if (name) {
      // Token match so serial-like names (Polar "8C6E...", KICKR "C61A",
      // "Schwinn 170") are not claimed as IC8/C6 consoles.
      return /\bic8\b/.test(name) || /\bc6\b/.test(name);
    }
    // Nameless consoles (and generic CSC/FTMS sensors) are only classified as
    // IC8 when BOTH the CSC and FTMS services are advertised together.
    const uuids = (peripheral?.advertisement?.serviceUuids || []).map(normalizeUuid);
    return uuids.includes(CSC_SERVICE_UUID) && uuids.includes(FTMS_SERVICE_UUID);
  }

  async connect() { // Discover and subscribe to the bike's CSC notifications and optional resistance characteristic.
    const attempt = new EventEmitter();
    attempt.cancelled = false;
    this.connectionAttempt = attempt;
    const cancelled = new Promise((_resolve, reject) => {
      attempt.once('cancel', () => reject(new Error('IC8 connection cancelled')));
    });
    cancelled.catch(() => {});
    try {
      await Promise.race([this.establish(attempt), cancelled]);
    } catch (error) {
      await this.cleanupFailedConnect();
      throw error;
    }
  }

  async establish(attempt) {
    const scanOptions = { allowDuplicates: false, active: true, cancellation: attempt };
    this.log.info?.('Scanning for Schwinn IC8 / Bowflex C6');
    const preDiscovered = this.preDiscoveredPeripheral;
    this.preDiscoveredPeripheral = null;
    const peripheral = preDiscovered && this.matchesPeripheral(preDiscovered)
      ? preDiscovered
      : await scan(this.noble, null, this.matchesPeripheral, scanOptions);
    this.throwIfCancelled(attempt);
    if (!peripheral) {
      throw new Error('Unable to find Schwinn IC8 / Bowflex C6 bike');
    }
    this.device = peripheral;
    await connectWithTimeout(peripheral);
    this.throwIfCancelled(attempt);
    this.log.info?.('Connected to IC8 peripheral', peripheral.address);
    // Teaching note: without a peripheral disconnect listener the app would
    // keep broadcasting the last power/cadence after the bike drops.
    peripheral.on('disconnect', this.onPeripheralDisconnectBound);

    const { characteristics } = await peripheral.discoverSomeServicesAndCharacteristicsAsync(
      [CSC_SERVICE_UUID, FTMS_SERVICE_UUID, IC8_VENDOR_SERVICE_UUID],
      []
    );
    this.throwIfCancelled(attempt);
    this.characteristics = characteristics || [];

    const findCharacteristic = uuid => this.characteristics.find(ch => normalizeUuid(ch.uuid) === uuid);
    const cscMeasurement = findCharacteristic(CSC_MEASUREMENT_UUID);
    const indoorBikeData = findCharacteristic(INDOOR_BIKE_DATA_UUID);
    // Teaching note: a console that publishes power over FTMS must not depend on
    // CSC, and a console that only publishes CSC must keep working. So each
    // telemetry source is subscribed independently and we only fail when
    // neither can be subscribed.
    if (!cscMeasurement && !indoorBikeData) {
      throw new Error('CSC Measurement characteristic not found');
    }

    let cscSubscribed = false;
    let ftmsSubscribed = false;
    if (cscMeasurement) {
      try {
        await cscMeasurement.subscribeAsync();
        this.throwIfCancelled(attempt);
        cscMeasurement.on('data', data => this.onCscData(data));
        cscSubscribed = true;
      } catch (error) {
        if (attempt.cancelled || this.connectionAttempt !== attempt) throw error;
        debug('CSC Measurement subscribe failed', error);
      }
    }

    if (indoorBikeData) {
      try {
        await indoorBikeData.subscribeAsync();
        this.throwIfCancelled(attempt);
        indoorBikeData.on('data', buf => this.onIndoorBikeData(buf));
        ftmsSubscribed = true;
      } catch (error) {
        if (attempt.cancelled || this.connectionAttempt !== attempt) throw error;
        debug('FTMS Indoor Bike Data subscribe failed', error);
      }
    }

    if (!cscSubscribed && !ftmsSubscribed) {
      throw new Error('Unable to subscribe to any IC8 measurement characteristic');
    }

    const resistanceChar = findCharacteristic('fff2'); // Community-documented custom characteristic for resistance.
    if (resistanceChar) {
      try {
        await resistanceChar.subscribeAsync();
        this.throwIfCancelled(attempt);
        resistanceChar.on('data', buf => this.onResistance(buf));
      } catch (error) {
        if (attempt.cancelled || this.connectionAttempt !== attempt) throw error;
        debug('IC8 resistance characteristic subscribe failed', error);
      }
    }

    this.throwIfCancelled(attempt);
    this.emit('ready', { bike: Ic8BikeClient.label });
  }

  throwIfCancelled(attempt) {
    if (attempt.cancelled || this.connectionAttempt !== attempt) {
      throw new Error('IC8 connection cancelled');
    }
  }

  async cleanupFailedConnect() {
    const device = this.device;
    this.connectionAttempt = null;
    if (device) {
      device.removeListener('disconnect', this.onPeripheralDisconnectBound);
    }
    this.device = null;
    this.resetRuntimeState();
    if (device) {
      try {
        await disconnectPeripheral(device);
      } catch (error) {
        debug('error releasing IC8 peripheral after failed connect', error);
      }
    }
  }

  resetRuntimeState() { // Drop all per-connection state so a same-instance reconnect starts clean.
    if (this.characteristics.length) {
      for (const ch of this.characteristics) {
        ch.removeAllListeners('data');
      }
      this.characteristics = [];
    }
    this.lastCrank = undefined;
    this.lastCrankChangeAt = null;
    this.crankIntervalMs = 0;
    this.lastWheel = undefined;
    this.lastWheelChangeAt = null;
    this.wheelIntervalMs = 0;
    this.wheelSpeed = undefined;
    this.indoorBikeDataAssembler.reset();
    this.nativePower = undefined;
    this.nativeCadence = undefined;
    this.ftmsSpeed = undefined;
    this.nativePowerAt = null;
    this.nativeCadenceAt = null;
    this.nativeReceivedAt = null;
    this.state = { rpm: 0, resistance: 0, watts: 0, speed: undefined };
  }

  get address() { // Report the connected console MAC, falling back to the configured target.
    if (this.device?.address) {
      return tryMacAddress(this.device.address) ?? this.device.address;
    }
    return this.targetAddress ? (tryMacAddress(this.targetAddress) ?? this.targetAddress) : null;
  }

  async disconnect() { // Disconnect cleanly when the app shuts down.
    const attempt = this.connectionAttempt;
    this.connectionAttempt = null;
    if (attempt && !attempt.cancelled) {
      attempt.cancelled = true;
      attempt.emit('cancel');
    }
    try {
      this.resetRuntimeState();
      if (this.device) {
        this.device.removeListener('disconnect', this.onPeripheralDisconnectBound);
        await disconnectPeripheral(this.device);
      }
    } catch (error) {
      debug('error during IC8 disconnect', error);
    } finally {
      this.device = null;
      this.resetRuntimeState();
    }
  }

  onPeripheralDisconnect() { // Emit a disconnect event so the app stops advertising stale data.
    const attempt = this.connectionAttempt;
    this.connectionAttempt = null;
    if (attempt && !attempt.cancelled) {
      attempt.cancelled = true;
      attempt.emit('cancel');
    }
    this.log.warn?.('IC8 peripheral disconnected');
    const address = this.device?.address;
    if (this.device) {
      this.device.removeListener('disconnect', this.onPeripheralDisconnectBound);
    }
    this.device = null;
    this.resetRuntimeState();
    this.emit('disconnect', { address });
  }

  onResistance(buf) { // Parse vendor resistance payload and update estimated power.
    if (!buf || buf.length === 0) {
      return;
    }
    const raw = buf.length >= 2 ? buf.readUInt16LE(0) : buf.readUInt8(0);
    const level = Math.max(0, Math.min(100, raw)); // Normalize the reported resistance level into 0..100 range.
    this.state.resistance = level / 100; // Convert to 0..1 fraction for the estimator.
    this.publish();
  }

  onIndoorBikeData(buf) { // Decode FTMS Indoor Bike Data and prefer its native power/cadence over the estimator.
    let parsed;
    try {
      parsed = this.indoorBikeDataAssembler.push(buf);
    } catch (error) {
      // A truncated/fragmented frame must never escape into the notification handler.
      debug('ignoring malformed FTMS Indoor Bike Data frame', error);
      return;
    }
    if (!parsed) return;
    const now = this.now();
    this.nativeReceivedAt = now;
    // Split/alternating notifications may omit power or cadence on one frame.
    // Keep the last native value per field until its own 10 s expiry in
    // publish() instead of blanking the ride every other notification.
    if (Number.isFinite(parsed.cadence)) {
      this.nativeCadence = parsed.cadence;
      this.nativeCadenceAt = now;
    }
    if (Number.isFinite(parsed.power)) {
      this.nativePower = parsed.power;
      this.nativePowerAt = now;
    }
    // A frame without speed clears FTMS speed so the wheel fallback (or the
    // app's cadence estimate) can take over instead of broadcasting stale speed.
    this.ftmsSpeed = Number.isFinite(parsed.speed) ? parsed.speed : undefined;
    if (Number.isFinite(parsed.resistance)) {
      // Match the existing vendor-resistance path's 0..100 estimator input.
      this.state.resistance = Math.max(0, Math.min(100, parsed.resistance)) / 100;
    }
    this.publish();
  }

  onCscData(buf) { // Parse CSC measurement data and update cadence/power estimate.
    if (!buf || buf.length < 1) {
      return;
    }
    const flags = buf.readUInt8(0);
    let offset = 1;
    // Teaching note: CSC field order is fixed by the flags. Wheel revolution
    // data (uint32 revolutions + uint16 timestamp) sits *before* the crank
    // data, so a combined wheel+crank packet needs its six bytes skipped.
    if (flags & 0x01) { // Wheel revolution data present.
      if (buf.length < offset + 6) {
        debug('ignoring malformed CSC measurement frame', buf.length);
        return;
      }
      offset += 6;
    }
    if (flags & 0x02) { // Crank revolution data present.
      if (buf.length < offset + 4) {
        // Malformed/truncated frame: ignore it rather than reading past the end
        // (RangeError here would escape into the notification handler).
        debug('ignoring malformed CSC measurement frame', buf.length);
        return;
      }
      offset += 4;
    }
    offset = 1;
    if (flags & 0x01) { // Wheel revolution data present.
      const wheelRevolutions = buf.readUInt32LE(offset);
      const wheelTimestamp = buf.readUInt16LE(offset + 4);
      this.updateWheelSpeed(wheelRevolutions, wheelTimestamp);
      offset += 6;
    }
    if (flags & 0x02) { // Crank revolution data present.
      const crankRevolutions = buf.readUInt16LE(offset);
      const crankTimestamp = buf.readUInt16LE(offset + 2);
      this.updateCadence(crankRevolutions, crankTimestamp);
    }
    this.publish();
  }

  updateWheelSpeed(wheelRevolutions, wheelTimestamp) { // Derive speed from cumulative CSC wheel data.
    if (!this.lastWheel) {
      this.lastWheel = { revolutions: wheelRevolutions, timestamp: wheelTimestamp };
      this.lastWheelChangeAt = this.now();
      return;
    }
    let deltaRevs = wheelRevolutions - this.lastWheel.revolutions;
    if (deltaRevs < 0) deltaRevs += 0x100000000; // Handle 32-bit wrap.
    let deltaTime = wheelTimestamp - this.lastWheel.timestamp;
    if (deltaTime < 0) deltaTime += 0x10000; // Handle 16-bit wrap.
    this.lastWheel = { revolutions: wheelRevolutions, timestamp: wheelTimestamp };
    if (deltaTime === 0 || deltaRevs === 0) {
      return;
    }
    const seconds = deltaTime / 1024; // CSC timestamps use 1/1024 second resolution.
    const circumference = this.config.wheelCircumferenceM ?? WHEEL_CIRCUMFERENCE_DEFAULT_M;
    const speed = (deltaRevs * circumference) / seconds;
    if (!Number.isFinite(speed) || speed > MAX_IC8_WHEEL_SPEED_MPS) {
      // A console counter reset or wrap mistake must not become a huge speed.
      this.lastWheelChangeAt = this.now();
      this.wheelSpeed = undefined;
      this.wheelIntervalMs = 0;
      return;
    }
    this.lastWheelChangeAt = this.now();
    this.wheelIntervalMs = (seconds * 1000) / deltaRevs;
    this.wheelSpeed = speed;
  }

  updateCadence(crankRevolutions, crankTimestamp) { // Derive RPM from cumulative crank data per CSC specification.
    if (!this.lastCrank) {
      this.lastCrank = { revolutions: crankRevolutions, timestamp: crankTimestamp };
      this.lastCrankChangeAt = this.now();
      return;
    }
    let deltaRevs = crankRevolutions - this.lastCrank.revolutions;
    if (deltaRevs < 0) deltaRevs += 0x10000; // Handle 16-bit wrap.
    let deltaTime = crankTimestamp - this.lastCrank.timestamp;
    if (deltaTime < 0) deltaTime += 0x10000; // Handle 16-bit wrap.
    this.lastCrank = { revolutions: crankRevolutions, timestamp: crankTimestamp };
    if (deltaTime === 0 || deltaRevs === 0) {
      // Notifications can arrive between revolutions. Elapsed inactivity,
      // checked in publish(), distinguishes a duplicate from stopped cranks.
      return;
    }
    const seconds = deltaTime / 1024; // CSC timestamps use 1/1024 second resolution.
    const rpm = (deltaRevs / seconds) * 60;
    this.lastCrankChangeAt = this.now();
    if (!Number.isFinite(rpm) || rpm > MAX_IC8_CADENCE_RPM) {
      // Treat a counter reset as a new baseline instead of broadcasting an RPM spike.
      this.crankIntervalMs = 0;
      this.state.rpm = 0;
      return;
    }
    this.crankIntervalMs = (seconds * 1000) / deltaRevs;
    this.state.rpm = Math.max(0, Math.round(rpm));
  }

  publish() { // Emit power/cadence whenever either input changes.
    const now = this.now();
    if (this.nativePowerAt !== null && now - this.nativePowerAt >= 10000) {
      this.nativePower = undefined;
      this.nativePowerAt = null;
    }
    if (this.nativeCadenceAt !== null && now - this.nativeCadenceAt >= 10000) {
      this.nativeCadence = undefined;
      this.nativeCadenceAt = null;
    }
    if (this.nativeReceivedAt !== null && now - this.nativeReceivedAt >= 10000) {
      this.ftmsSpeed = undefined;
      this.nativeReceivedAt = null;
    }
    if (this.lastWheelChangeAt !== null) {
      const wheelInactivityMs = Math.max(3000, this.wheelIntervalMs * 2);
      if (now - this.lastWheelChangeAt >= wheelInactivityMs) {
        this.wheelSpeed = undefined;
        this.lastWheel = undefined;
        this.lastWheelChangeAt = null;
        this.wheelIntervalMs = 0;
      }
    }
    // FTMS speed wins; CSC wheel speed is the fallback when the console omits it.
    if (Number.isFinite(this.ftmsSpeed)) {
      this.state.speed = this.ftmsSpeed;
    } else if (Number.isFinite(this.wheelSpeed)) {
      this.state.speed = this.wheelSpeed;
    } else {
      this.state.speed = undefined;
    }
    // Allow at least two revolutions at the last observed cadence so slow
    // pedaling does not look like a stop between notifications.
    const inactivityMs = Math.max(3000, this.crankIntervalMs * 2);
    if (this.lastCrankChangeAt !== null && now - this.lastCrankChangeAt >= inactivityMs) {
      this.state.rpm = 0;
      this.lastCrank = undefined;
      this.lastCrankChangeAt = null;
      this.crankIntervalMs = 0;
    }
    const { rpm, resistance } = this.state;
    // Native FTMS cadence wins; CSC-derived rpm is the fallback for consoles
    // that only publish the CSC service.
    const cadence = Number.isFinite(this.nativeCadence) ? this.nativeCadence : rpm;
    const hasNativePower = Number.isFinite(this.nativePower);
    // Teaching note: with native power available, trust it even when no cadence
    // source is present. Without it, "no cadence" is the only stationary signal.
    const pedalling = cadence > 0 || (hasNativePower && this.nativePower > 0);
    if (!pedalling) {
      this.state.watts = 0;
      this.emitStats(0, 0);
      return;
    }
    let watts;
    if (hasNativePower) {
      // Power reported by the console itself, forwarded without extra smoothing.
      watts = this.nativePower;
    } else {
      // No native FTMS power: keep estimating from cadence + resistance.
      watts = estimatePower(cadence, resistance, {
        scale: this.config.powerScale ?? 1.0,
        offset: this.config.powerOffset ?? 0,
        minWatts: 0,
        maxWatts: 2000
      });
    }
    this.state.watts = watts;
    this.emitStats(watts, cadence);
  }

  emitStats(power, cadence) { // Emit stats, attaching FTMS speed only when the console reports it.
    const payload = { power, cadence };
    if (Number.isFinite(this.state.speed)) {
      payload.speed = this.state.speed;
    }
    this.emit('stats', payload);
  }
}
