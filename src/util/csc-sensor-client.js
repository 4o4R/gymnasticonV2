/**
 * Shared BLE Cycling Speed and Cadence (CSC 0x1816 / 0x2a5b) sensor client.
 *
 * SpeedSensorClient and CadenceSensorClient are thin specialisations of this
 * class. Both parse the same CSC Measurement notification, so connection
 * setup, scan ownership, retries, watchdog timers and shared-link coordination
 * live here once.
 *
 * A combined wheel+crank sensor advertises the same service/characteristic for
 * both clients. The connection registry below lets the second client join the
 * first client's GATT link instead of connecting again (which noble treats as
 * an error) or disconnecting it.
 */

import {EventEmitter} from 'events';
import {ScanCoordinator, createScanTag, waitForPeripheral} from './scan-coordinator.js';
import {beginPeripheralConnection, disconnectPeripheral} from './noble-wrapper.js';

const EVENT_TIME_MAX = 0x10000;
const WHEEL_REV_MAX = 0x100000000;
const CRANK_REV_MAX = 0x10000;
const EVENT_TIME_UNIT_SECONDS = 1 / 1024;
const WHEEL_DATA_BYTES = 6; // uint32 revolutions + uint16 event time
const CRANK_DATA_BYTES = 4; // uint16 revolutions + uint16 event time
const FLAG_WHEEL = 0x01;
const FLAG_CRANK = 0x02;
const DEFAULT_SERVICE_UUID = '1816'; // Cycling Speed and Cadence
const DEFAULT_CHARACTERISTIC_UUID = '2a5b'; // CSC Measurement
const DEFAULT_WHEEL_CIRCUMFERENCE_M = 2.1;
const DEFAULT_CONNECT_TIMEOUT_SECONDS = 8;
const DEFAULT_SETUP_TIMEOUT_MS = 10000;
const DEFAULT_UNSUBSCRIBE_TIMEOUT_MS = 1000;
const DEFAULT_RETRY_DELAY_MS = 60000;
const DEFAULT_MAX_RETRY_DELAY_MS = 300000;

export const MAX_PLAUSIBLE_SPEED_MPS = 60; // 216 km/h; rejects counter resets and wrap mistakes
export const MAX_PLAUSIBLE_CADENCE_RPM = 300;
export const DEFAULT_EXCLUDED_LOCAL_NAMES = ['GymnasticonV2'];

const SPEED_MODE = {
  kind: 'speed',
  label: 'SpeedSensorClient',
  noun: 'speed',
  scanTagPrefix: 'speed-sensor',
  counterField: 'wheelRevolutions',
  counterMax: WHEEL_REV_MAX,
  maxRate: MAX_PLAUSIBLE_SPEED_MPS,
  dataHandlerField: 'onSpeedDataBound',
};

const CADENCE_MODE = {
  kind: 'cadence',
  label: 'CadenceSensorClient',
  noun: 'cadence',
  scanTagPrefix: 'cadence-sensor',
  counterField: 'crankRevolutions',
  counterMax: CRANK_REV_MAX,
  maxRate: MAX_PLAUSIBLE_CADENCE_RPM,
  dataHandlerField: 'onCadenceDataBound',
};

export function normalizeExcludeLocalNames(value) {
  if (value === undefined) {
    return DEFAULT_EXCLUDED_LOCAL_NAMES.map(item => item.toLowerCase());
  }
  if (value === null || value === false) {
    return [];
  }
  const list = Array.isArray(value) ? value : [value];
  return list
    .filter(item => typeof item === 'string' && item.trim())
    .map(item => item.trim().toLowerCase());
}

function counterDelta(current, previous, maxValue) {
  if (!Number.isFinite(current) || !Number.isFinite(previous)) {
    return 0;
  }
  if (current >= previous) {
    return current - previous;
  }
  return (maxValue - previous) + current;
}

function unrefTimer(timer) {
  if (timer && typeof timer.unref === 'function') {
    timer.unref();
  }
  return timer;
}

// One physical CSC link may serve several clients (e.g. a combined wheel+crank
// sensor with both optional sensor clients enabled). Entries are keyed per
// noble instance so independent adapters/tests never interfere.
const endpointRegistry = new WeakMap();

function registryFor(noble) {
  if (!noble || (typeof noble !== 'object' && typeof noble !== 'function')) {
    return null;
  }
  let registry = endpointRegistry.get(noble);
  if (!registry) {
    registry = new Map();
    endpointRegistry.set(noble, registry);
  }
  return registry;
}

function peripheralIdentity(peripheral) {
  return peripheral?.id || peripheral?.address || peripheral?.uuid || 'unknown-peripheral';
}

function endpointKey(peripheral, serviceUuid, characteristicUuid) {
  return `${peripheralIdentity(peripheral)}|${serviceUuid}|${characteristicUuid}`;
}

function capabilityKey(kind) {
  return kind === 'speed' ? 'wheel' : 'crank';
}

function otherCapabilityKey(kind) {
  return kind === 'speed' ? 'crank' : 'wheel';
}

function lookupEndpoint(noble, peripheral, serviceUuid, characteristicUuid) {
  const registry = registryFor(noble);
  if (!registry) {
    return null;
  }
  return registry.get(endpointKey(peripheral, serviceUuid, characteristicUuid)) || null;
}

function createEndpoint(noble, peripheral, serviceUuid, characteristicUuid) {
  const registry = registryFor(noble);
  const key = endpointKey(peripheral, serviceUuid, characteristicUuid);
  const entry = {
    key,
    noble,
    peripheral,
    serviceUuid,
    characteristicUuid,
    state: 'connecting',
    characteristic: null,
    members: new Set(),
    notifications: 0,
    capabilities: {wheel: false, crank: false},
    unsupportedKinds: new Set(),
    readyPromise: null,
    resolveReady: null,
    rejectReady: null,
  };
  entry.readyPromise = new Promise((resolve, reject) => {
    entry.resolveReady = resolve;
    entry.rejectReady = reject;
  });
  // A failed owner may have no waiting clients; avoid an unhandled rejection.
  entry.readyPromise.catch(() => {});
  registry.set(key, entry);
  return entry;
}

function settleEndpointReady(entry) {
  entry.state = 'ready';
  const resolve = entry.resolveReady;
  entry.resolveReady = null;
  entry.rejectReady = null;
  if (resolve) resolve(entry);
}

function removeEndpoint(entry, error) {
  if (!entry) {
    return;
  }
  entry.state = 'closed';
  const registry = registryFor(entry.noble);
  if (registry && registry.get(entry.key) === entry) {
    registry.delete(entry.key);
  }
  if (entry.rejectReady) {
    const reject = entry.rejectReady;
    entry.resolveReady = null;
    entry.rejectReady = null;
    reject(error || new Error('CSC sensor connection closed'));
  }
}

export class CscSensorClient extends EventEmitter {
  constructor(noble, options = {}, mode = SPEED_MODE) {
    super();
    this.noble = noble;
    this.mode = mode;
    this.kind = mode.kind;
    this.label = mode.label;
    this.noun = mode.noun;
    this.logger = options.logger || console;
    this.connectionManager = options.connectionManager;

    // Teaching note: discovery goes through the shared scan owner so this
    // client's timeout cannot stop the radio for other optional sensors.
    this.scanCoordinator = options.scanCoordinator || new ScanCoordinator(noble, {logger: this.logger});
    this.scanTag = options.scanTag || createScanTag(mode.scanTagPrefix);

    this.deviceName = options.deviceName;
    this.serviceUuid = String(options.serviceUuid || DEFAULT_SERVICE_UUID).toLowerCase();
    this.characteristicUuid = String(options.characteristicUuid || DEFAULT_CHARACTERISTIC_UUID).toLowerCase();
    this.excludeLocalNames = normalizeExcludeLocalNames(options.excludeLocalNames);
    if (mode.kind === 'speed') {
      this.wheelCircumferenceM = Number.isFinite(options.wheelCircumferenceM) && options.wheelCircumferenceM > 0
        ? options.wheelCircumferenceM
        : DEFAULT_WHEEL_CIRCUMFERENCE_M;
    }

    this.connectTimeout = Number.isFinite(options.connectTimeout)
      ? options.connectTimeout
      : DEFAULT_CONNECT_TIMEOUT_SECONDS;
    this.setupTimeoutMs = Number.isFinite(options.setupTimeoutMs)
      ? options.setupTimeoutMs
      : DEFAULT_SETUP_TIMEOUT_MS;
    this.unsubscribeTimeoutMs = Number.isFinite(options.unsubscribeTimeoutMs) && options.unsubscribeTimeoutMs >= 0
      ? options.unsubscribeTimeoutMs
      : DEFAULT_UNSUBSCRIBE_TIMEOUT_MS;
    this.statTimeout = Number.isFinite(options.statTimeout) ? options.statTimeout : 5000;
    this.maxConnectRetries = Number.isFinite(options.maxConnectRetries) ? options.maxConnectRetries : Infinity;
    this.retryDelay = Number.isFinite(options.retryDelay) ? options.retryDelay : DEFAULT_RETRY_DELAY_MS;
    this.maxRetryDelay = Number.isFinite(options.maxRetryDelay) ? options.maxRetryDelay : DEFAULT_MAX_RETRY_DELAY_MS;

    this.peripheral = null;
    this.characteristic = null;
    this.endpoint = null;
    this.attempt = null;
    this.lastEventTime = null;
    this[mode.counterField] = 0;
    this.isConnected = false;
    this.connecting = false;
    this.shouldReconnect = true;
    this.connectionGeneration = 0;
    this.discoveryAttempt = null;

    this.connectTimer = null;
    this.statTimer = null;
    this.retryTimer = null;
    this.retryCount = 0;

    this.onSensorDataBound = (data) => this.handleNotification(data);
    this[mode.dataHandlerField] = this.onSensorDataBound;
    this.onDisconnectBound = () => this.handlePeripheralDisconnect();
  }

  /**
   * Start discovery and connection process.
   * Emits 'connected' on success, 'connect-failed' on failure.
   */
  async connect() {
    if (this.isConnected || this.connecting) {
      return;
    }
    this.connecting = true;
    this.shouldReconnect = true;
    const generation = ++this.connectionGeneration;
    this.logger.log(`[${this.label}] Starting ${this.noun} sensor discovery...`);

    let attempt = null;
    let deadlineTimer = null;
    try {
      const timeoutMs = Number.isFinite(this.connectTimeout) && this.connectTimeout > 0
        ? Math.round(this.connectTimeout * 1000)
        : 0;
      // A combined wheel+crank sensor often stops advertising once the first
      // client connects. Join that live GATT link before scanning for it again.
      let peripheral = this.findJoinableEndpoint()?.peripheral || null;
      if (peripheral) {
        this.logger.log(`[${this.label}] Reusing active CSC link for ${peripheral?.advertisement?.localName || 'Unknown'}`);
      } else {
        peripheral = await this.scanForPeripheral(timeoutMs);
        if (generation !== this.connectionGeneration) return;
        if (!peripheral) {
          // Re-check after the scan: the other client may have connected while
          // we were waiting for an advertisement that will never arrive.
          peripheral = this.findJoinableEndpoint()?.peripheral || null;
        }
      }
      this.peripheral = peripheral;

      if (!this.shouldReconnect) {
        this.connecting = false;
        this.cleanupConnection();
        return;
      }

      if (!this.peripheral) {
        this.emit('connect-failed', `${this.mode.label.replace('Client', '')} sensor not found`);
        this.connecting = false;
        this.scheduleReconnect();
        return;
      }

      if (typeof this.peripheral.connectAsync !== 'function') {
        throw new Error(`${this.mode.label.replace('Client', '')} sensor discovery returned a non-connectable peripheral`);
      }

      const name = this.peripheral?.advertisement?.localName || 'Unknown';
      this.logger.log(`[${this.label}] Found ${this.noun} sensor: ${name}`);

      attempt = {
        generation,
        peripheral,
        characteristic: null,
        endpoint: null,
        cancel: null,
        released: false,
        physicalDisconnect: false,
        connectionPromise: null,
      };
      this.attempt = attempt;
      const interrupted = new Promise((_resolve, reject) => {
        attempt.cancel = reject;
      });
      if (Number.isFinite(this.setupTimeoutMs) && this.setupTimeoutMs > 0) {
        deadlineTimer = unrefTimer(setTimeout(() => {
          if (attempt.cancel) {
            attempt.cancel(new Error(`${this.label} GATT setup timed out after ${this.setupTimeoutMs}ms`));
          }
        }, this.setupTimeoutMs));
        this.connectTimer = deadlineTimer;
      }
      const step = async (work) => {
        const result = await Promise.race([Promise.resolve(work), interrupted]);
        if (attempt.released || this.attempt !== attempt || generation !== this.connectionGeneration || !this.shouldReconnect) {
          throw new Error(`${this.label} setup cancelled`);
        }
        return result;
      };

      // Listen before the first GATT request: noble leaves discovery promises
      // pending when a peripheral disconnects midway through setup.
      peripheral.on('disconnect', this.onDisconnectBound);

      let endpoint = lookupEndpoint(this.noble, peripheral, this.serviceUuid, this.characteristicUuid);
      if (endpoint && endpoint.state === 'connecting') {
        try {
          await step(endpoint.readyPromise);
        } catch (waitError) {
          if (attempt.released || this.attempt !== attempt || generation !== this.connectionGeneration || !this.shouldReconnect) {
            throw waitError;
          }
          // The other client's setup failed; this client can try to own the link.
          endpoint = lookupEndpoint(this.noble, peripheral, this.serviceUuid, this.characteristicUuid);
        }
      }

      if (endpoint && endpoint.state === 'ready' && endpoint.characteristic) {
        endpoint.members.add(this);
        attempt.endpoint = endpoint;
        attempt.characteristic = endpoint.characteristic;
        this.endpoint = endpoint;
        this.characteristic = endpoint.characteristic;
        this.characteristic.on('data', this.onSensorDataBound);
        this.logger.log(`[${this.label}] Sharing existing CSC link for ${name}`);
      } else {
        endpoint = createEndpoint(this.noble, peripheral, this.serviceUuid, this.characteristicUuid);
        endpoint.members.add(this);
        attempt.endpoint = endpoint;
        this.endpoint = endpoint;

        let connection;
        if (this.connectionManager) {
          connection = this.connectionManager.connect(peripheral, {
            isCancelled: () => !this.shouldReconnect || generation !== this.connectionGeneration || this.attempt !== attempt || attempt.released,
          });
        } else {
          beginPeripheralConnection(peripheral);
          connection = peripheral.connectAsync();
        }
        const connectionPromise = Promise.resolve(connection);
        attempt.connectionPromise = connectionPromise;
        connectionPromise.then(() => {
          if (attempt.released || this.attempt !== attempt || generation !== this.connectionGeneration) {
            if (this.peripheral !== peripheral) void disconnectPeripheral(peripheral);
          }
        }, () => {});
        await step(connectionPromise);
        this.logger.log(`[${this.label}] Connected to peripheral`);

        const discovered = await step(
          peripheral.discoverSomeServicesAndCharacteristicsAsync([this.serviceUuid], [this.characteristicUuid])
        );
        const characteristics = discovered?.characteristics;
        const characteristic = Array.isArray(characteristics)
          ? characteristics.find(item => String(item?.uuid || '').toLowerCase() === this.characteristicUuid)
          : null;
        if (!characteristic) {
          throw new Error(`Characteristic ${this.characteristicUuid} not found`);
        }
        attempt.characteristic = characteristic;
        this.characteristic = characteristic;
        characteristic.on('data', this.onSensorDataBound);
        this.logger.log(`[${this.label}] Discovered ${this.noun} measurement characteristic`);
        await step(characteristic.subscribeAsync());
        if (endpoint.state === 'connecting') {
          endpoint.characteristic = characteristic;
          settleEndpointReady(endpoint);
        }
      }

      if (attempt.released || this.attempt !== attempt || generation !== this.connectionGeneration || !this.shouldReconnect) {
        throw new Error(`${this.label} setup cancelled`);
      }

      this.isConnected = true;
      this.connecting = false;
      this.retryCount = 0;
      this.emit('connected');
      this.logger.log(`[${this.label}] Subscribed to ${this.noun} notifications`);
      this.startStatTimer();
    } catch (error) {
      if (attempt) {
        attempt.cancel = null;
      }
      if (deadlineTimer) {
        clearTimeout(deadlineTimer);
      }
      if (this.connectTimer === deadlineTimer) {
        this.connectTimer = null;
      }
      if (attempt && attempt.released) {
        // An intentional stop cancelled the wait while the native connect was
        // still in flight. Wait for that attempt to settle, then release the
        // late physical link so it cannot be mistaken for a successor's link.
        await this.finishLateConnection(attempt);
        return;
      }
      if (attempt && attempt.generation !== this.connectionGeneration) {
        await this.releaseAttempt(attempt, {skipUnsubscribe: attempt.physicalDisconnect});
        return;
      }
      if (!attempt) {
        if (generation !== this.connectionGeneration) return;
        this.connecting = false;
        this.cleanupConnection();
        if (!this.shouldReconnect) return;
        this.emit('connect-failed', error.message);
        this.scheduleReconnect();
        return;
      }
      this.logger.error(`[${this.label}] Connection failed: ${error.message}`);
      attempt.closed = true;
      const skipUnsubscribe = attempt.physicalDisconnect;
      await this.releaseAttempt(attempt, {skipUnsubscribe});
      if (!this.shouldReconnect) {
        return;
      }
      this.emit('connect-failed', error.message);
      this.scheduleReconnect();
    } finally {
      if (attempt) {
        attempt.cancel = null;
      }
      if (deadlineTimer) {
        clearTimeout(deadlineTimer);
      }
      if (this.connectTimer === deadlineTimer) {
        this.connectTimer = null;
      }
    }
  }

  async finishLateConnection(attempt) {
    const connectionPromise = attempt?.connectionPromise;
    if (!connectionPromise) {
      return;
    }
    try {
      await connectionPromise;
    } catch (_error) {
      return;
    }
    const peripheral = attempt.peripheral;
    if (peripheral && this.peripheral !== peripheral) {
      try {
        await disconnectPeripheral(peripheral);
      } catch (error) {
        this.logger.warn(`[${this.label}] Failed to release late connection: ${error.message}`);
      }
    }
  }

  /**
   * Discover a sensor while holding the shared scan.
   * @param {number} timeoutMs - discovery window (0 = wait forever).
   * @returns {Promise<object|null>} the matching peripheral, or null.
   */
  async scanForPeripheral(timeoutMs) {
    const attempt = new EventEmitter();
    attempt.scanTag = createScanTag(this.scanTag);
    attempt.cancelled = false;
    this.discoveryAttempt = attempt;
    try {
      const scanning = await this.scanCoordinator.acquire(attempt.scanTag);
      if (!scanning || !this.shouldReconnect || attempt.cancelled) {
        return null;
      }
      return await waitForPeripheral(
        this.noble,
        (peripheral) => this.matchesFilter(peripheral) && !this.isEndpointIncompatible(peripheral),
        {timeoutMs, cancellation: attempt}
      );
    } finally {
      await this.releaseScan(attempt);
    }
  }

  /**
   * Drop this client's claim on the shared scan.
   * @private
   */
  async releaseScan(attempt = this.discoveryAttempt) {
    if (!attempt) return;
    attempt.cancelled = true;
    attempt.emit('cancel');
    if (this.discoveryAttempt === attempt) this.discoveryAttempt = null;
    try {
      await this.scanCoordinator.release(attempt.scanTag);
    } catch (error) {
      console.warn(`[${this.label}] Failed to release shared scan: ${error?.message || error}`);
    }
  }

  /**
   * Check if a peripheral matches our search criteria.
   * With a name filter, both the name and the CSC service UUID must match.
   */
  matchesFilter(peripheral) {
    if (this.isExcludedLocalName(peripheral)) {
      return false;
    }
    const localName = String(peripheral?.advertisement?.localName || '');
    const nameMatches = this.deviceName
      ? localName.toLowerCase().includes(String(this.deviceName).toLowerCase())
      : false;
    const serviceUuids = peripheral?.advertisement?.serviceUuids;
    const hasService = Array.isArray(serviceUuids) && serviceUuids.some(
      uuid => String(uuid || '').toLowerCase() === this.serviceUuid
    );

    if (this.deviceName) {
      return hasService && nameMatches;
    }
    return Boolean(hasService);
  }

  isEndpointIncompatible(peripheral) {
    const entry = lookupEndpoint(this.noble, peripheral, this.serviceUuid, this.characteristicUuid);
    if (!entry) {
      return false;
    }
    if (entry.unsupportedKinds?.has(this.kind)) {
      return true;
    }
    return entry.notifications > 0 &&
      entry.capabilities[otherCapabilityKey(this.kind)] &&
      !entry.capabilities[capabilityKey(this.kind)];
  }

  findJoinableEndpoint() {
    const registry = registryFor(this.noble);
    if (!registry) {
      return null;
    }
    for (const entry of registry.values()) {
      if (entry.serviceUuid !== this.serviceUuid || entry.characteristicUuid !== this.characteristicUuid) {
        continue;
      }
      if (entry.state !== 'ready' || !entry.characteristic || !entry.peripheral) {
        continue;
      }
      if (!entry.members || entry.members.size === 0) {
        continue;
      }
      if (this.isEndpointIncompatible(entry.peripheral)) {
        continue;
      }
      if (this.matchesFilter(entry.peripheral)) {
        return entry;
      }
    }
    return null;
  }

  isExcludedLocalName(peripheral) {
    const localName = peripheral?.advertisement?.localName;
    if (typeof localName !== 'string' || !localName) {
      return false;
    }
    const normalized = localName.toLowerCase();
    return this.excludeLocalNames.some(pattern => normalized.includes(pattern));
  }

  recordEndpointCapabilities(hasWheelRevolutions, hasCrankRevolutions) {
    const endpoint = this.endpoint;
    if (!endpoint) {
      return;
    }
    endpoint.notifications = (endpoint.notifications || 0) + 1;
    if (hasWheelRevolutions) {
      endpoint.capabilities.wheel = true;
      endpoint.unsupportedKinds?.delete('speed');
    }
    if (hasCrankRevolutions) {
      endpoint.capabilities.crank = true;
      endpoint.unsupportedKinds?.delete('cadence');
    }
  }

  markEndpointUnsupported() {
    const endpoint = this.endpoint;
    if (!endpoint || endpoint.state !== 'ready') {
      return;
    }
    if (!endpoint.capabilities?.[capabilityKey(this.kind)]) {
      endpoint.unsupportedKinds?.add(this.kind);
    }
  }

  async unsubscribeCharacteristic(characteristic) {
    const timeoutMs = this.unsubscribeTimeoutMs;
    if (!(timeoutMs > 0)) {
      await characteristic.unsubscribeAsync();
      return;
    }
    let timer;
    try {
      await Promise.race([
        Promise.resolve().then(() => characteristic.unsubscribeAsync()),
        new Promise((_resolve, reject) => {
          timer = unrefTimer(setTimeout(
            () => reject(new Error(`unsubscribe timed out after ${timeoutMs}ms`)),
            timeoutMs
          ));
        }),
      ]);
    } finally {
      if (timer) {
        clearTimeout(timer);
      }
    }
  }

  /**
   * Parse a CSC Measurement notification (0x2a5b, CSC spec v1.0 §4.2).
   * Flags bit 0 = wheel revolution data present (uint32 revs + uint16 time),
   * bit 1 = crank revolution data present (uint16 revs + uint16 time).
   */
  handleNotification(data) {
    try {
      if (!data || typeof data.length !== 'number' || data.length < 1) {
        this.logger.warn(`[${this.label}] Ignoring empty ${this.noun} data`);
        return;
      }
      if (typeof data.readUInt32LE !== 'function' || typeof data.readUInt16LE !== 'function') {
        this.logger.warn(`[${this.label}] Ignoring malformed ${this.noun} data`);
        return;
      }

      const flags = data[0] & 0xff;
      const hasWheelRevolutions = !!(flags & FLAG_WHEEL);
      const hasCrankRevolutions = !!(flags & FLAG_CRANK);
      const expectedLength = 1
        + (hasWheelRevolutions ? WHEEL_DATA_BYTES : 0)
        + (hasCrankRevolutions ? CRANK_DATA_BYTES : 0);
      if (data.length < expectedLength) {
        this.logger.warn(`[${this.label}] Ignoring truncated ${this.noun} data: ${data.length} bytes`);
        return;
      }
      this.recordEndpointCapabilities(hasWheelRevolutions, hasCrankRevolutions);

      let offset = 1;
      let newCounter;
      let eventTime;
      if (this.mode.kind === 'speed') {
        if (!hasWheelRevolutions) {
          this.logger.warn(`[${this.label}] Speed data has no wheel revolution count`);
          return;
        }
        newCounter = data.readUInt32LE(1);
        eventTime = data.readUInt16LE(5);
      } else {
        if (!hasCrankRevolutions) {
          this.logger.warn(`[${this.label}] Cadence data has no crank revolution count`);
          return;
        }
        if (hasWheelRevolutions) {
          offset += WHEEL_DATA_BYTES;
        }
        newCounter = data.readUInt16LE(offset);
        eventTime = data.readUInt16LE(offset + 2);
      }

      const counterField = this.mode.counterField;
      const previousCounter = this[counterField];
      const hasPrevious = this.lastEventTime !== null;

      if (!hasPrevious) {
        this[counterField] = newCounter;
        this.lastEventTime = eventTime;
        this.startStatTimer();
        this.emitStats(newCounter, 0, 0, 0);
        return;
      }

      const timeTicks = counterDelta(eventTime, this.lastEventTime, EVENT_TIME_MAX);
      const revolutions = counterDelta(newCounter, previousCounter, this.mode.counterMax);

      if (timeTicks === 0) {
        if (revolutions === 0) {
          // Many sensors repeat an unchanged notification. It proves the link
          // is alive but must not flicker speed/cadence to 0.
          this.startStatTimer();
          return;
        }
        this.logger.warn(
          `[${this.label}] Ignoring implausible ${this.noun} jump: ${revolutions} revs with no elapsed event time`
        );
        this[counterField] = newCounter;
        this.lastEventTime = eventTime;
        this.startStatTimer();
        return;
      }

      const timeSinceLastEvent = timeTicks * EVENT_TIME_UNIT_SECONDS;
      const rate = this.computeRate(revolutions, timeSinceLastEvent);
      if (!Number.isFinite(rate) || rate > this.mode.maxRate) {
        this.logger.warn(
          `[${this.label}] Ignoring implausible ${this.noun} delta: ${revolutions} revs in ${timeSinceLastEvent.toFixed(3)}s`
        );
        this[counterField] = newCounter;
        this.lastEventTime = eventTime;
        this.startStatTimer();
        return;
      }

      this[counterField] = newCounter;
      this.lastEventTime = eventTime;
      this.startStatTimer();
      this.emitStats(newCounter, revolutions, timeSinceLastEvent, this.roundRate(rate));
    } catch (error) {
      this.logger.error(`[${this.label}] Error parsing ${this.noun} data: ${error.message}`);
    }
  }

  computeRate(revolutions, timeSeconds) {
    if (this.mode.kind === 'speed') {
      return (revolutions * this.wheelCircumferenceM) / timeSeconds;
    }
    return (revolutions / timeSeconds) * 60;
  }

  roundRate(rate) {
    return this.mode.kind === 'cadence' ? Math.round(rate) : rate;
  }

  emitStats(counter, revolutionsSinceLastEvent, timeSinceLastEvent, rate) {
    const stats = {
      [this.mode.counterField]: counter,
      revolutionsSinceLastEvent,
      timeSinceLastEvent,
    };
    if (this.mode.kind === 'speed') {
      stats.speedMps = rate;
    } else {
      stats.cadenceRpm = rate;
    }
    stats.timestamp = Date.now();
    this.emit('stats', stats);
  }

  startStatTimer() {
    if (!Number.isFinite(this.statTimeout) || this.statTimeout <= 0) {
      return;
    }
    if (this.statTimer) {
      clearTimeout(this.statTimer);
    }
    this.statTimer = unrefTimer(setTimeout(() => {
      this.statTimer = null;
      this.logger.warn(`[${this.label}] No ${this.noun} data received - assuming disconnect`);
      this.markEndpointUnsupported();
      this.onDisconnect();
    }, this.statTimeout));
  }

  handlePeripheralDisconnect() {
    if (this.attempt && this.connecting && this.attempt.cancel) {
      this.attempt.physicalDisconnect = true;
      this.attempt.cancel(new Error(`${this.label} peripheral disconnected during setup`));
      return;
    }
    this.onDisconnect({physical: true});
  }

  onDisconnect(options = {}) {
    if (!this.isConnected && !this.connecting) return;
    const attempt = this.attempt;
    if (this.connecting && attempt && attempt.cancel) {
      attempt.physicalDisconnect = Boolean(options.physical);
      attempt.cancel(new Error(`${this.label} peripheral disconnected during setup`));
      return;
    }
    if (!this.shouldReconnect) {
      if (attempt) void this.releaseAttempt(attempt, {skipUnsubscribe: Boolean(options.physical)});
      else this.cleanupConnection();
      return;
    }

    this.logger.warn(`[${this.label}] ${this.noun} sensor disconnected`);
    this.emit('disconnect-detected');
    this.clearStatTimer();
    const teardown = attempt
      ? this.releaseAttempt(attempt, {skipUnsubscribe: Boolean(options.physical)})
      : Promise.resolve(this.cleanupConnection());
    void teardown.catch(error => {
      console.warn(`[${this.label}] Failed to release connection: ${error?.message || error}`);
    });
    this.scheduleReconnect();
  }

  scheduleReconnect() {
    if (!this.shouldReconnect) return;
    if (Number.isFinite(this.maxConnectRetries) && this.retryCount >= this.maxConnectRetries) {
      this.logger.error(`[${this.label}] Max reconnection attempts (${this.maxConnectRetries}) reached`);
      this.emit('connection-failed');
      return;
    }

    const delay = Math.min(this.retryDelay * Math.pow(2, this.retryCount), this.maxRetryDelay);
    this.retryCount++;

    const attemptLabel = Number.isFinite(this.maxConnectRetries)
      ? `${this.retryCount}/${this.maxConnectRetries}`
      : `${this.retryCount}`;
    this.logger.log(`[${this.label}] Scheduling reconnect in ${delay}ms (attempt ${attemptLabel})`);

    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
    }
    this.retryTimer = unrefTimer(setTimeout(() => {
      this.retryTimer = null;
      void this.reconnect();
    }, Math.round(delay)));
  }

  async reconnect() {
    if (!this.shouldReconnect) return;
    const generation = this.connectionGeneration;
    try {
      await this.disconnect({reconnect: true});
      if (!this.shouldReconnect || generation !== this.connectionGeneration) return;
      await this.connect();
    } catch (error) {
      if (!this.shouldReconnect || generation !== this.connectionGeneration) return;
      this.logger.error(`[${this.label}] Reconnection failed: ${error.message}`);
      this.scheduleReconnect();
    }
  }

  async disconnect({reconnect = false} = {}) {
    if (!reconnect) {
      this.shouldReconnect = false;
      this.connectionGeneration += 1;
    }
    const generation = this.connectionGeneration;
    this.clearStatTimer();
    this.clearRetryTimer();
    if (this.connectTimer) {
      clearTimeout(this.connectTimer);
      this.connectTimer = null;
    }
    const attempt = this.attempt;
    if (attempt && attempt.cancel) {
      const cancel = attempt.cancel;
      attempt.cancel = null;
      cancel(new Error(`${this.label} connection stopped`));
    }
    await this.releaseScan();
    if (generation !== this.connectionGeneration) return;

    if (attempt) {
      await this.releaseAttempt(attempt, {skipUnsubscribe: false});
    }
    if (generation === this.connectionGeneration) {
      this.cleanupConnection();
    }
  }

  async releaseAttempt(attempt, {skipUnsubscribe = false} = {}) {
    if (!attempt || attempt.released) {
      return;
    }
    attempt.released = true;
    const {peripheral, characteristic, endpoint} = attempt;
    if (characteristic) {
      characteristic.removeListener('data', this.onSensorDataBound);
    }
    if (peripheral) {
      peripheral.removeListener('disconnect', this.onDisconnectBound);
    }

    let keepPhysicalLink = false;
    if (endpoint) {
      endpoint.members.delete(this);
      if (endpoint.state === 'connecting') {
        removeEndpoint(endpoint, new Error(`${this.label} connection cancelled`));
      } else if (endpoint.members.size > 0) {
        keepPhysicalLink = true;
      } else {
        removeEndpoint(endpoint);
      }
    }

    if (!keepPhysicalLink) {
      if (characteristic && !skipUnsubscribe) {
        try {
          await this.unsubscribeCharacteristic(characteristic);
        } catch (error) {
          this.logger.warn(`[${this.label}] Failed to unsubscribe: ${error.message}`);
        }
      }
      if (peripheral) {
        try {
          await disconnectPeripheral(peripheral);
        } catch (error) {
          this.logger.warn(`[${this.label}] Failed to disconnect: ${error.message}`);
        }
      }
    }

    const isCurrent = this.attempt === attempt;
    if (isCurrent) {
      this.isConnected = false;
      this.connecting = false;
      this.lastEventTime = null;
      this[this.mode.counterField] = 0;
      this.attempt = null;
    }
    if (this.characteristic === characteristic) this.characteristic = null;
    if (this.peripheral === peripheral) this.peripheral = null;
    if (this.endpoint === endpoint) this.endpoint = null;
  }

  /**
   * Get current connection status.
   */
  getStatus() {
    return {
      connected: this.isConnected,
      [this.mode.counterField]: this[this.mode.counterField],
      deviceName: this.peripheral?.advertisement?.localName || 'Unknown',
    };
  }

  clearStatTimer() {
    if (this.statTimer) {
      clearTimeout(this.statTimer);
      this.statTimer = null;
    }
  }

  clearRetryTimer() {
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }

  cleanupConnection() {
    this.isConnected = false;
    this.connecting = false;
    this.lastEventTime = null;
    this[this.mode.counterField] = 0;
    if (this.characteristic) {
      this.characteristic.removeListener('data', this.onSensorDataBound);
      this.characteristic = null;
    }
    if (this.peripheral) {
      this.peripheral.removeListener('disconnect', this.onDisconnectBound);
      this.peripheral = null;
    }
    this.endpoint = null;
    this.attempt = null;
  }
}

export {SPEED_MODE, CADENCE_MODE};
export {DEFAULT_SERVICE_UUID as CSC_SERVICE_UUID, DEFAULT_CHARACTERISTIC_UUID as CSC_CHARACTERISTIC_UUID};
