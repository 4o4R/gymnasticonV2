import {EventEmitter} from 'events';
import {scan, createAddressFilter, stopScanningSafely} from '../util/ble-scan.js';
import {macAddress} from '../util/mac-address.js';
import {monotonicMs} from '../util/time.js';
import {connectWithTimeout, disconnectPeripheral} from '../util/noble-wrapper.js';
import {loadDependency, toDefaultExport} from '../util/optional-deps.js';
import {FTMS_SERVICE_UUID, INDOOR_BIKE_DATA_UUID, IndoorBikeDataAssembler} from './ftms-indoor-bike.js';

const debugModule = loadDependency('debug', '../../stubs/debug.cjs', import.meta);
const debuglog = toDefaultExport(debugModule)('gym:bikes:ftms');

// Consoles known to speak spec-compliant FTMS (variable-layout Indoor Bike Data).
const FTMS_NAME_PATTERNS = [/^iconsole\+/i];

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

function advertisesFtms(peripheral) {
  const uuids = peripheral?.advertisement?.serviceUuids || [];
  return uuids.some(uuid => String(uuid).toLowerCase() === FTMS_SERVICE_UUID);
}

// Consoles stay awake while connected. After an idle release we hold off reconnecting
// until the console sleeps, or until it outlasts its own sleep timeout (someone is riding).
// Module-level so it survives the app recreating the client on each connect attempt.
const rest = {since: null, lastSeen: 0, announced: false};

export function resetIdleRest() {
  rest.since = null;
  rest.lastSeen = 0;
  rest.announced = false;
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
   * @param {number} [options.consoleSleepMs] - how long the console stays awake on its own once released
   * @param {number} [options.consoleQuietMs] - no advertisements for this long = console asleep
   */
  constructor(noble, filter = matchesFtmsName, options = {}) {
    super();
    const {peripheral = null, idleTimeoutMs = 0, consoleSleepMs = 0, consoleQuietMs = 30000} = options;
    this.noble = noble;
    this.filter = filter;
    this.preDiscoveredPeripheral = peripheral;
    this.idleTimeoutMs = idleTimeoutMs;
    this.consoleSleepMs = consoleSleepMs;
    this.consoleQuietMs = consoleQuietMs;
    this.state = 'disconnected';
    this.connectionAttempt = null;
    this.stats = {power: 0, cadence: 0};
    this.assembler = new IndoorBikeDataAssembler();
    this.onReceive = this.onReceive.bind(this);
    this.onDisconnect = this.onDisconnect.bind(this);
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
      if (this.state === 'connecting') this.state = 'disconnected';
      throw error;
    }
  }

  async establish(attempt) {
    if (rest.since) {
      await this.waitForConsoleSleep(attempt);
    }
    const preDiscovered = this.preDiscoveredPeripheral;
    this.preDiscoveredPeripheral = null;
    this.scanSeen = {devices: new Set(), events: 0};
    // No service UUID filter: many consoles only expose FTMS after connecting, not in their advertisement.
    // Duplicates on: with them off the controller reports each device once, which an earlier probe scan may consume.
    // Keep scanning while connecting: the HCI socket addon connects via a blocking kernel L2CAP
    // connect(), which needs advertisements and otherwise freezes the event loop for ~40 s.
    const peripheral = preDiscovered && this.filter(preDiscovered)
      ? preDiscovered
      : await scan(this.noble, null, this.filter, {
        allowDuplicates: true,
        active: true,
        stopScanOnMatch: false,
        cancellation: attempt,
        onDiscovery: p => {
          this.scanSeen.events += 1;
          this.scanSeen.devices.add(p?.address);
        },
      });
    this.throwIfCancelled(attempt);
    if (!peripheral) {
      throw new Error('Unable to find FTMS bike');
    }
    console.log(`[ftms] found ${peripheral.advertisement?.localName ?? 'unnamed'} (${peripheral.address}); connecting`);
    this.peripheral = peripheral;
    try {
      await connectWithTimeout(peripheral);
    } finally {
      await stopScanningSafely(this.noble);
    }
    this.throwIfCancelled(attempt);
    peripheral.on('disconnect', this.onDisconnect);

    const {characteristics} = await peripheral.discoverSomeServicesAndCharacteristicsAsync(
      [FTMS_SERVICE_UUID], [INDOOR_BIKE_DATA_UUID]);
    this.throwIfCancelled(attempt);
    const [indoorBikeData] = characteristics;
    if (!indoorBikeData) {
      throw new Error('FTMS Indoor Bike Data characteristic not found');
    }
    this.indoorBikeData = indoorBikeData;
    this.indoorBikeData.on('data', this.onReceive);
    await this.indoorBikeData.subscribeAsync();
    this.throwIfCancelled(attempt);

    this.lastActive = monotonicMs();
    this.state = 'connected';
  }

  waitForConsoleSleep(attempt) {
    if (!rest.announced) {
      console.log('[ftms] bike was released while idle; waiting for its console to sleep before reconnecting');
      rest.announced = true;
    }
    return new Promise(resolve => {
      const onDiscover = p => {
        if (this.filter(p)) {
          rest.lastSeen = monotonicMs();
        }
      };
      const finish = () => {
        clearInterval(timer);
        this.noble.removeListener('discover', onDiscover);
        attempt.removeListener('cancel', finish);
        resolve();
      };
      const check = () => {
        const now = monotonicMs();
        const asleep = now - rest.lastSeen >= this.consoleQuietMs;
        const stillAwake = now - rest.since >= this.consoleSleepMs + this.consoleQuietMs;
        if (!asleep && !stillAwake) {
          return;
        }
        console.log(asleep
          ? '[ftms] console is asleep; will reconnect when it wakes'
          : '[ftms] console stayed awake past its sleep timeout; someone is riding, reconnecting');
        resetIdleRest();
        finish();
      };
      this.noble.on('discover', onDiscover);
      attempt.once('cancel', finish);
      const timer = setInterval(check, Math.min(1000, this.consoleQuietMs / 4));
      Promise.resolve(this.noble.startScanningAsync?.([], true)).catch(() => {});
    });
  }

  throwIfCancelled(attempt) {
    if (attempt.cancelled || this.connectionAttempt !== attempt) {
      throw new Error('FTMS bike connect aborted');
    }
  }

  get address() {
    return this.peripheral ? macAddress(this.peripheral.address) : undefined;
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
    if (!record) return; // More Data: the console has not finished this measurement.
    // The parser omits speed when it reads 0, so the app falls back to its cadence-based estimate.
    this.stats = {
      power: record.power ?? this.stats.power,
      cadence: record.cadence ?? this.stats.cadence,
      ...(record.speed !== undefined ? {speed: record.speed} : {}),
    };
    this.emit('stats', {...this.stats});
    this.checkIdle();
  }

  checkIdle() {
    const now = monotonicMs();
    if (this.stats.power > 0 || this.stats.cadence > 0) {
      this.lastActive = now;
      return;
    }
    if (this.idleTimeoutMs > 0 && this.state === 'connected' && now - this.lastActive >= this.idleTimeoutMs) {
      console.log(`[ftms] no pedalling for ${Math.round(this.idleTimeoutMs / 60000)} min; releasing the bike so its console can sleep`);
      rest.since = now;
      rest.lastSeen = now;
      this.disconnect();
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
    if (this.state === 'disconnected' || !this.peripheral) {
      this.state = 'disconnected';
      return;
    }
    this.state = 'disconnecting';
    try {
      await disconnectPeripheral(this.peripheral);
    } catch (err) {
      debuglog('error disconnecting from FTMS bike', err);
    } finally {
      if (this.state !== 'disconnected') {
        this.onDisconnect();
      }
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
    this.assembler.reset();
    if (this.state === 'disconnected') {
      return;
    }
    this.state = 'disconnected';
    let address;
    if (this.peripheral) {
      this.peripheral.off('disconnect', this.onDisconnect);
      address = this.peripheral.address;
      this.peripheral = null;
    }
    if (this.indoorBikeData) {
      this.indoorBikeData.off('data', this.onReceive);
      this.indoorBikeData = null;
    }
    this.stats = {power: 0, cadence: 0};
    this.emit('disconnect', {address});
  }
}
