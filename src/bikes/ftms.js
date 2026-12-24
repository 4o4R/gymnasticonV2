import {EventEmitter} from 'events';
import {scan, createAddressFilter, stopScanningSafely} from '../util/ble-scan.js';
import {createScanTag} from '../util/scan-coordinator.js';
import {tryMacAddress} from '../util/mac-address.js';
import {monotonicMs} from '../util/time.js';
import {connectWithTimeout, disconnectPeripheral} from '../util/noble-wrapper.js';
import {loadDependency, toDefaultExport} from '../util/optional-deps.js';
import {FTMS_SERVICE_UUID, INDOOR_BIKE_DATA_UUID, IndoorBikeDataAssembler} from './ftms-indoor-bike.js';
import {advertisesFtms, markRidden, restMachine} from './ftms-discovery.js';

const debugModule = loadDependency('debug', '../../stubs/debug.cjs', import.meta);
const debuglog = toDefaultExport(debugModule)('gym:bikes:ftms');

// Consoles known to speak spec-compliant FTMS (variable-layout Indoor Bike Data).
// The Grupetto app on a Peloton tablet speaks FTMS too, but a tablet has no console sleep to protect.
const GRUPETTO_NAME = /^grupetto/i;
const FTMS_NAME_PATTERNS = [/^iconsole\+/i, GRUPETTO_NAME];
const FAILED_GUESS_REST_MS = 30000;
const NOT_A_BIKE_REST_MS = 600000; // e.g. a treadmill; not forever, in case the lookup was just a radio glitch

function isGrupetto(peripheral) {
  return GRUPETTO_NAME.test(peripheral?.advertisement?.localName || '');
}

export function matchesFtmsName(peripheral) {
  const name = peripheral?.advertisement?.localName || '';
  return FTMS_NAME_PATTERNS.some(pattern => pattern.test(name));
}

/**
 * Build the scan filter: MAC address when configured, else any FTMS advertiser or known console name.
 */
export function createFtmsFilter(address) {
  return address
    ? createAddressFilter(address)
    : peripheral => advertisesFtms(peripheral) || matchesFtmsName(peripheral);
}

// Consoles stay awake while connected. After an idle release we hold off reconnecting
// until the console sleeps, or until it outlasts its own sleep timeout (someone is riding).
// Module-level so it survives the app recreating the client on each connect attempt.
const rest = {since: null, lastSeen: 0, announced: false, asleep: false, expiresAt: null};

export function resetIdleRest() {
  rest.since = null;
  rest.lastSeen = 0;
  rest.announced = false;
  rest.asleep = false;
  rest.expiresAt = null;
}

/**
 * True while a released FTMS bike is waiting for its console to sleep/wake.
 * Autodetect uses this to avoid scanning a sleeping console (and to avoid
 * handing the client a peripheral captured before the console slept).
 */
export function isIdleRestPending() {
  if (rest.since === null) {
    return false;
  }
  if (rest.expiresAt !== null && monotonicMs() >= rest.expiresAt) {
    resetIdleRest();
    return false;
  }
  return true;
}

/**
 * Generic client for bikes exposing the standard Fitness Machine Service.
 */
export class FtmsBikeClient extends EventEmitter {
  /**
   * @param {Noble} noble
   * @param {function} filter - peripheral filter used while scanning
   * @param {object} [options]
   * @param {object} [options.peripheral] - peripheral autodetect already matched
   * @param {number} [options.idleTimeoutMs] - release the bike after this long without power/cadence (0 disables)
   * @param {number} [options.unriddenReleaseMs] - autodetect guessed this bike: release it if nobody pedals within this time (0 disables)
   * @param {number} [options.consoleSleepMs] - how long the console stays awake on its own once released
   * @param {number} [options.consoleQuietMs] - no advertisements for this long = console asleep
   * @param {number} [options.fieldStaleMs] - expire omitted power/cadence/heart-rate fields after this long
   * @param {function} [options.now] - clock used for field staleness (defaults to monotonicMs)
   * @param {object} [options.scanCoordinator] - optional shared scan coordinator for the sleep scan
   */
  constructor(noble, filter = matchesFtmsName, options = {}) {
    super();
    const {
      peripheral = null,
      idleTimeoutMs = 0,
      unriddenReleaseMs = 0,
      consoleSleepMs = 0,
      consoleQuietMs = 30000,
      fieldStaleMs = 5000,
      now = monotonicMs,
      scanCoordinator = null,
    } = options;
    this.noble = noble;
    this.supportsHeartRate = true;
    this.filter = filter;
    this.preDiscoveredPeripheral = peripheral;
    this.idleTimeoutMs = idleTimeoutMs;
    this.unriddenReleaseMs = unriddenReleaseMs;
    this.consoleSleepMs = consoleSleepMs;
    this.consoleQuietMs = consoleQuietMs;
    this.fieldStaleMs = fieldStaleMs;
    this.now = now;
    this.scanCoordinator = scanCoordinator;
    this.sleepScanTag = createScanTag('ftms-sleep');
    this.state = 'disconnected';
    this.connectionAttempt = null;
    this.stats = {power: 0, cadence: 0};
    this.fieldSeen = {};
    this.lastStatsAt = null;
    this.idleTimer = null;
    this.emitDisconnectEvent = undefined;
    this.assembler = new IndoorBikeDataAssembler();
    this.onReceive = this.onReceive.bind(this);
    this.onDisconnect = this.onDisconnect.bind(this);
  }

  /**
   * Extra time the App connect watchdog should allow when this client will
   * wait for its console to sleep before scanning.
   * @param {number} baseMs - the App's normal connect timeout.
   * @returns {number} timeout budget in milliseconds.
   */
  getConnectTimeoutMs(baseMs) {
    if (isIdleRestPending()) {
      return baseMs + this.consoleSleepMs + this.consoleQuietMs + 5000;
    }
    return baseMs;
  }

  static get label() {
    return 'ftms';
  }

  async connect() {
    if (this.state === 'connected') {
      throw new Error('Already connected');
    }
    const attempt = new EventEmitter();
    attempt.cancelled = false;
    this.connectionAttempt = attempt;
    this.state = 'connecting';
    // Cancelling must also interrupt steps that never settle (a scan without a match, or GATT
    // discovery after the bike dropped mid-setup).
    const cancelled = new Promise((_resolve, reject) => {
      attempt.once('cancel', () => reject(new Error('FTMS bike connect aborted')));
    });
    cancelled.catch(() => {});
    try {
      await Promise.race([this.establish(attempt), cancelled]);
    } catch (error) {
      if (this.unriddenReleaseMs > 0 && this.peripheral) {
        restMachine(this.peripheral, FAILED_GUESS_REST_MS); // Give other bikes a turn before trying it again.
      }
      await this.cleanupFailedConnect();
      throw error;
    }
  }

  async cleanupFailedConnect() {
    const peripheral = this.peripheral;
    this.connectionAttempt = null;
    this.emitDisconnectEvent = undefined;
    this.stopIdleWatch();
    if (this.indoorBikeData) {
      this.indoorBikeData.off?.('data', this.onReceive);
      this.indoorBikeData = null;
    }
    if (peripheral) {
      peripheral.off?.('disconnect', this.onDisconnect);
      if (this.peripheral === peripheral) {
        this.peripheral = null;
      }
      try {
        await disconnectPeripheral(peripheral);
      } catch (err) {
        debuglog('error releasing FTMS bike after failed connect', err);
      }
    }
    this.assembler.reset();
    this.stats = {power: 0, cadence: 0};
    this.fieldSeen = {};
    this.lastStatsAt = null;
    this.state = 'disconnected';
    if (rest.since !== null) {
      resetIdleRest();
    }
  }

  async establish(attempt) {
    const restPending = isIdleRestPending();
    if (restPending) {
      await this.waitForConsoleSleep(attempt);
      this.throwIfCancelled(attempt);
    }
    // A peripheral autodetect captured before the console slept is stale: the
    // wake scan below must wait for the console to advertise again.
    const preDiscovered = restPending ? null : this.preDiscoveredPeripheral;
    this.preDiscoveredPeripheral = null;
    this.scanSeen = {devices: new Set(), events: 0};
    // No service UUID filter: many consoles only expose FTMS after connecting, not in their advertisement.
    // Duplicates on: with them off the controller reports each device once, which an earlier probe scan may consume.
    // Keep scanning while connecting: the HCI socket addon connects via a blocking kernel L2CAP
    // connect(), which needs advertisements and otherwise freezes the event loop for ~40 s.
    let scanStarted = false;
    let peripheral;
    try {
      if (preDiscovered && this.filter(preDiscovered)) {
        peripheral = preDiscovered;
      } else {
        scanStarted = true;
        peripheral = await scan(this.noble, null, this.filter, {
          allowDuplicates: true,
          active: true,
          stopScanOnMatch: false,
          cancellation: attempt,
          onDiscovery: p => {
            this.scanSeen.events += 1;
            this.scanSeen.devices.add(p?.address);
          },
        });
      }
      this.throwIfCancelled(attempt);
      if (!peripheral) {
        throw new Error('Unable to find FTMS bike');
      }
      console.log(`[ftms] found ${peripheral.advertisement?.localName ?? 'unnamed'} (${peripheral.address}); connecting`);
      this.peripheral = peripheral;
      await connectWithTimeout(peripheral);
    } finally {
      if (scanStarted) {
        await stopScanningSafely(this.noble);
      }
    }
    this.throwIfCancelled(attempt);
    peripheral.on('disconnect', this.onDisconnect);

    const {characteristics} = await peripheral.discoverSomeServicesAndCharacteristicsAsync(
      [FTMS_SERVICE_UUID], [INDOOR_BIKE_DATA_UUID]);
    this.throwIfCancelled(attempt);
    const [indoorBikeData] = characteristics || [];
    if (!indoorBikeData) {
      if (this.unriddenReleaseMs > 0 || isGrupetto(peripheral)) {
        restMachine(peripheral, NOT_A_BIKE_REST_MS);
      }
      throw new Error('FTMS Indoor Bike Data characteristic not found');
    }
    this.indoorBikeData = indoorBikeData;
    this.indoorBikeData.on('data', this.onReceive);
    await this.indoorBikeData.subscribeAsync();
    this.throwIfCancelled(attempt);

    if (isGrupetto(peripheral)) {
      this.idleTimeoutMs = 0;
    }
    this.lastActive = monotonicMs();
    this.lastStatsAt = null;
    this.state = 'connected';
    resetIdleRest();
    this.startIdleWatch();
  }

  startIdleWatch() {
    this.stopIdleWatch();
    const limits = [this.idleTimeoutMs, this.unriddenReleaseMs].filter(ms => ms > 0);
    if (!limits.length) {
      return;
    }
    const intervalMs = Math.max(10, Math.min(1000, Math.min(...limits) / 4));
    this.idleTimer = setInterval(() => this.checkIdle(), intervalMs);
    if (typeof this.idleTimer.unref === 'function') {
      this.idleTimer.unref();
    }
  }

  stopIdleWatch() {
    if (this.idleTimer) {
      clearInterval(this.idleTimer);
      this.idleTimer = null;
    }
  }

  waitForConsoleSleep(attempt) {
    if (rest.asleep) {
      return Promise.resolve();
    }
    if (!rest.announced) {
      console.log('[ftms] bike was released while idle; waiting for its console to sleep before reconnecting');
      rest.announced = true;
    }
    return new Promise(resolve => {
      let settled = false;
      let timer = null;
      let scanAttempted = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearInterval(timer);
        this.noble.removeListener('discover', onDiscover);
        attempt.removeListener('cancel', finish);
        Promise.resolve(this.stopSleepScan(scanAttempted)).then(resolve, resolve);
      };
      const onDiscover = p => {
        if (this.filter(p)) {
          rest.lastSeen = monotonicMs();
        }
      };
      const check = () => {
        const now = monotonicMs();
        const asleep = now - rest.lastSeen >= this.consoleQuietMs;
        const stillAwake = now - rest.since >= this.consoleSleepMs + this.consoleQuietMs;
        if (!asleep && !stillAwake) {
          return;
        }
        if (asleep) {
          console.log('[ftms] console is asleep; will reconnect when it wakes');
          rest.asleep = true;
          finish();
          return;
        }
        console.log('[ftms] console stayed awake past its sleep timeout; someone is riding, reconnecting');
        resetIdleRest();
        finish();
      };
      if (attempt.cancelled) {
        finish();
        return;
      }
      this.noble.on('discover', onDiscover);
      attempt.once('cancel', finish);
      // Require a full quiet window observed by this wait, never a stale
      // timestamp from before a reconnect attempt started.
      rest.lastSeen = Math.max(rest.lastSeen, monotonicMs());
      timer = setInterval(check, Math.max(10, Math.min(1000, this.consoleQuietMs / 4)));
      scanAttempted = true;
      this.startSleepScan();
    });
  }

  startSleepScan() {
    if (this.scanCoordinator) {
      Promise.resolve(this.scanCoordinator.acquire(this.sleepScanTag))
        .catch(error => debuglog('failed to start idle-rest scan', error));
      return;
    }
    Promise.resolve(this.noble.startScanningAsync?.([], true)).catch(() => {});
  }

  stopSleepScan(scanAttempted) {
    if (this.scanCoordinator) {
      return Promise.resolve(this.scanCoordinator.release(this.sleepScanTag))
        .catch(error => debuglog('failed to stop idle-rest scan', error));
    }
    if (scanAttempted) {
      return stopScanningSafely(this.noble);
    }
    return Promise.resolve();
  }

  throwIfCancelled(attempt) {
    if (attempt.cancelled || this.connectionAttempt !== attempt) {
      throw new Error('FTMS bike connect aborted');
    }
  }

  get address() {
    if (!this.peripheral) {
      return undefined;
    }
    return tryMacAddress(this.peripheral.address) ?? this.peripheral.address;
  }

  onReceive(data) {
    this.emit('data', data);
    let record;
    try {
      record = this.assembler.push(data);
    } catch (e) {
      debuglog('ignoring indoor bike data', e.message);
      return;
    }
    if (!record) return;
    const now = this.now();
    this.lastStatsAt = monotonicMs();
    const stats = {...this.stats};
    if (record.power !== undefined) {
      stats.power = record.power;
      this.fieldSeen.power = now;
    } else if (this.fieldExpired('power', now)) {
      stats.power = 0;
      delete this.fieldSeen.power;
    }
    if (record.cadence !== undefined) {
      stats.cadence = record.cadence;
      this.fieldSeen.cadence = now;
    } else if (this.fieldExpired('cadence', now)) {
      stats.cadence = 0;
      delete this.fieldSeen.cadence;
    }
    if (record.resistance !== undefined) {
      stats.resistance = record.resistance;
      this.fieldSeen.resistance = now;
    } else if (this.fieldExpired('resistance', now)) {
      delete stats.resistance;
      delete this.fieldSeen.resistance;
    }
    if (record.heartRate !== undefined) {
      if (record.heartRate > 0) {
        stats.heartRate = record.heartRate;
        this.fieldSeen.heartRate = now;
      } else {
        delete stats.heartRate;
        delete this.fieldSeen.heartRate;
      }
    } else if (this.fieldExpired('heartRate', now)) {
      delete stats.heartRate;
      delete this.fieldSeen.heartRate;
    }
    // The parser omits speed when it reads 0, so the app falls back to its cadence-based estimate.
    if (record.speed !== undefined) {
      stats.speed = record.speed;
    } else {
      delete stats.speed;
    }
    this.stats = stats;
    this.emit('stats', {...this.stats});
    this.checkIdle();
  }

  fieldExpired(field, now) {
    const seen = this.fieldSeen[field];
    return seen !== undefined && now - seen >= this.fieldStaleMs;
  }

  checkIdle() {
    const now = monotonicMs();
    const statsFresh = this.lastStatsAt !== null && now - this.lastStatsAt < this.fieldStaleMs;
    if (statsFresh && (this.stats.power > 0 || this.stats.cadence > 0)) {
      this.lastActive = now;
      if (this.unriddenReleaseMs > 0) {
        this.unriddenReleaseMs = 0;
        markRidden(this.peripheral);
      }
      return;
    }
    if (this.unriddenReleaseMs > 0 && this.state === 'connected' && now - this.lastActive >= this.unriddenReleaseMs) {
      console.log('[ftms] nobody is pedalling this bike; releasing it and looking for others');
      restMachine(this.peripheral, Math.max(this.consoleSleepMs, FAILED_GUESS_REST_MS), now);
      this.disconnect();
      return;
    }
    if (this.idleTimeoutMs > 0 && this.state === 'connected' &&
      this.lastActive !== undefined && now - this.lastActive >= this.idleTimeoutMs) {
      console.log(`[ftms] no pedalling for ${Math.round(this.idleTimeoutMs / 60000)} min; releasing the bike so its console can sleep`);
      rest.since = now;
      rest.lastSeen = now;
      rest.asleep = false;
      rest.announced = false;
      rest.expiresAt = now + this.consoleSleepMs + this.consoleQuietMs + 60000;
      this.disconnect();
    }
  }

  teardownConnection(emitEvent) {
    const peripheral = this.peripheral;
    let address;
    this.stopIdleWatch();
    if (peripheral) {
      peripheral.off?.('disconnect', this.onDisconnect);
      address = peripheral.address;
    }
    this.peripheral = null;
    if (this.indoorBikeData) {
      this.indoorBikeData.off?.('data', this.onReceive);
      this.indoorBikeData = null;
    }
    this.assembler.reset();
    this.stats = {power: 0, cadence: 0};
    this.fieldSeen = {};
    this.lastStatsAt = null;
    this.state = 'disconnected';
    if (emitEvent) {
      this.emit('disconnect', {address});
    }
  }

  async disconnect() {
    const attempt = this.connectionAttempt;
    this.connectionAttempt = null;
    if (attempt && !attempt.cancelled) {
      if (this.scanSeen && !this.peripheral) {
        console.log(`[ftms] scan aborted without a match: ${this.scanSeen.events} advertisement(s) from ${this.scanSeen.devices.size} device(s)`);
      }
      attempt.cancelled = true;
      attempt.emit('cancel');
    }
    this.stopIdleWatch();
    const peripheral = this.peripheral;
    if (!peripheral) {
      this.teardownConnection(false);
      return;
    }
    const hadActiveState = this.state !== 'disconnected';
    this.emitDisconnectEvent = hadActiveState;
    this.state = 'disconnecting';
    try {
      await disconnectPeripheral(peripheral);
    } catch (err) {
      debuglog('error disconnecting from FTMS bike', err);
    }
    const alreadyTornDown = this.peripheral !== peripheral;
    const shouldEmit = this.emitDisconnectEvent;
    this.emitDisconnectEvent = undefined;
    this.teardownConnection(false);
    if (!alreadyTornDown && shouldEmit) {
      this.emit('disconnect', {address: peripheral.address});
    }
  }

  onDisconnect() {
    // Dropped during setup: noble never settles the pending GATT discovery, so fail the connect.
    const attempt = this.connectionAttempt;
    this.connectionAttempt = null;
    if (attempt && !attempt.cancelled) {
      attempt.cancelled = true;
      attempt.emit('cancel');
    }
    if (this.state === 'disconnected' && !this.peripheral) {
      return;
    }
    const hadActiveState = this.state !== 'disconnected';
    const emitEvent = this.emitDisconnectEvent !== false;
    this.emitDisconnectEvent = undefined;
    const address = this.peripheral?.address;
    this.teardownConnection(false);
    if (hadActiveState && emitEvent) {
      this.emit('disconnect', {address});
    }
  }
}
