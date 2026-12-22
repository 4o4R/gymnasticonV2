import util from 'util';
import fs from 'fs';
import {EventEmitter} from 'events';
import {execFile} from 'child_process';
const execFileAsync = util.promisify(execFile);
const HCITOOL_TIMEOUT_MS = 3000;
import {scan} from '../util/ble-scan.js';
import {tryMacAddress} from '../util/mac-address.js';
import {createDropoutFilter} from '../util/dropout-filter.js';
import {CONNECT_TIMEOUT_MS, connectWithTimeout, disconnectPeripheral} from '../util/noble-wrapper.js';

export const FLYWHEEL_LOCALNAME = 'Flywheel 1';

// GATT service/characteristic UUIDs
const UART_SERVICE_UUID = '6e400001b5a3f393e0a9e50e24dcca9e';
const UART_RX_UUID = '6e400002b5a3f393e0a9e50e24dcca9e';
const UART_TX_UUID = '6e400003b5a3f393e0a9e50e24dcca9e';

// stats packet parsing
const STATS_PKT_MAGIC = Buffer.from([0xff, 0x1f, 0x0c]); // identifies a stats packet
const STATS_PKT_IDX_POWER = 3; // 16-bit power (watts) data offset within packet
const STATS_PKT_IDX_CADENCE = 12; // 8-bit cadence (rpm) data offset within packet

// the bike's desired LE connection parameters (needed for BlueZ workaround)
const LE_MIN_INTERVAL = 16*1.25;
const LE_MAX_INTERVAL = 60*1.25;
const LE_LATENCY = 0;
const LE_SUPERVISION_TIMEOUT = 4000;

import {loadDependency, toDefaultExport} from '../util/optional-deps.js';

const debugModule = loadDependency('debug', '../../stubs/debug.cjs', import.meta);
const debuglog = toDefaultExport(debugModule)('gym:bikes:flywheel');

function normalizeUuid(uuid) {
  return String(uuid || '').toLowerCase().replace(/-/g, '');
}

/**
 * Handles communication with Flywheel indoor training bike using the bike's
 * proprietary protocol atop a standard Bluetooth LE GATT Nordic UART Service.
 */
export class FlywheelBikeClient extends EventEmitter {
  /**
    * Create a FlywheelBikeClient instance.
    * @param {Noble} noble - a Noble instance.
    * @param {function} filter - filter to specify bike when more than one is present
    * @param {object} [options]
    * @param {number} [options.connectTimeoutMs] - override the connect budget (ms)
    */
  constructor(noble, filter, options = {}) {
    super();
    this.noble = noble;
    this.filter = filter;
    // Teaching note: noble's connect() has no timeout argument (see
    // connectWithTimeout), so the budget is owned here.
    this.connectTimeoutMs = Number.isFinite(options.connectTimeoutMs) ? options.connectTimeoutMs : CONNECT_TIMEOUT_MS;
    this.logger = options.logger || console;
    this.state = 'disconnected';
    // Autodetect already matched a peripheral; reuse it instead of scanning again.
    this.preDiscoveredPeripheral = options.peripheral || null;
    this.connectionAttempt = null;
    this.peripheral = null;
    this.tx = null;
    this.rx = null;
    this.emitDisconnectEvent = undefined;
    this.onReceive = this.onReceive.bind(this);
    this.onDisconnect = this.onDisconnect.bind(this);
  }

  /**
    * Establish a connection to the bike's Bluetooth LE GATT Nordic UART Service.
    */
  async connect() {
    if (this.state === 'connected') {
      throw new Error('Already connected');
    }

    const attempt = new EventEmitter();
    attempt.cancelled = false;
    this.connectionAttempt = attempt;
    this.state = 'connecting';
    const cancelled = new Promise((_resolve, reject) => {
      attempt.once('cancel', () => reject(new Error('Flywheel connection cancelled')));
    });
    cancelled.catch(() => {});
    try {
      await Promise.race([this.establish(attempt), cancelled]);
    } catch (error) {
      await this.cleanupFailedConnect();
      throw error;
    }
  }

  throwIfCancelled(attempt) {
    if (attempt.cancelled || this.connectionAttempt !== attempt) {
      throw new Error('Flywheel connection cancelled');
    }
  }

  async establish(attempt) {
    this.fixPowerDropout = createDropoutFilter();
    const scanOptions = {
      allowDuplicates: false,
      active: true,
      cancellation: attempt,
    };
    const preDiscovered = this.preDiscoveredPeripheral;
    this.preDiscoveredPeripheral = null;
    const peripheral = preDiscovered && this.filter(preDiscovered)
      ? preDiscovered
      : await scan(this.noble, [UART_SERVICE_UUID], this.filter, scanOptions);
    this.throwIfCancelled(attempt);
    if (!peripheral) {
      throw new Error('Unable to find Flywheel bike');
    }
    this.peripheral = peripheral;

    // Teaching note: noble's connectAsync is util.promisify(connect) and
    // connect() only accepts a callback, so the LE connection parameters could
    // never be handed to noble — passing them made the completion throw
    // "callback is not a function". Connect with a bounded wait instead and let
    // updateConnectionParameters() (below) push the LE parameters.
    await connectWithTimeout(peripheral, this.connectTimeoutMs);
    this.throwIfCancelled(attempt);
    peripheral.on('disconnect', this.onDisconnect);
    try {
      // The Nordic UART firmware expects the central to acknowledge its desired
      // connection parameters. BlueZ sometimes ignores this, which causes the
      // bike to hang up after ~30 seconds. Running `hcitool lecup` immediately
      // after the connection cements the timing so the link stays alive on Pi Zero.
      await updateConnectionParameters(
        peripheral,
        LE_MIN_INTERVAL,
        LE_MAX_INTERVAL,
        LE_LATENCY,
        LE_SUPERVISION_TIMEOUT
      );
    } catch (err) {
      const message = `[flywheel] Connection-parameter workaround failed; the bike may disconnect after ~30 seconds: ${err?.message || err}`;
      debuglog(message);
      if (typeof this.logger?.warn === 'function') {
        this.logger.warn(message);
      } else {
        console.warn(message);
      }
    }
    this.throwIfCancelled(attempt);

    // discover services/characteristics
    const {characteristics} = await peripheral.discoverSomeServicesAndCharacteristicsAsync(
      [UART_SERVICE_UUID], [UART_TX_UUID, UART_RX_UUID]);
    this.throwIfCancelled(attempt);
    // Do not rely on the order noble returns handles: UART TX is the notify
    // (bike -> client) characteristic and UART RX is the write (client -> bike) one.
    const discovered = Array.isArray(characteristics) ? characteristics : [];
    const txUuid = normalizeUuid(UART_TX_UUID);
    const rxUuid = normalizeUuid(UART_RX_UUID);
    const tx = discovered.find(characteristic => normalizeUuid(characteristic?.uuid) === txUuid);
    const rx = discovered.find(characteristic => normalizeUuid(characteristic?.uuid) === rxUuid);
    if (!tx || !rx) {
      throw new Error('Flywheel UART characteristics not found');
    }
    this.tx = tx;
    this.rx = rx;

    // subscribe to receive data
    tx.on('read', this.onReceive);
    await tx.subscribeAsync();
    this.throwIfCancelled(attempt);

    this.state = 'connected';
  }

  async cleanupFailedConnect() {
    const peripheral = this.peripheral;
    this.connectionAttempt = null;
    this.emitDisconnectEvent = undefined;
    if (this.tx) {
      this.tx.off?.('read', this.onReceive);
      this.tx = null;
    }
    this.rx = null;
    if (peripheral) {
      peripheral.off?.('disconnect', this.onDisconnect);
      if (this.peripheral === peripheral) {
        this.peripheral = null;
      }
      try {
        await disconnectPeripheral(peripheral);
      } catch (err) {
        debuglog('error releasing Flywheel bike after failed connect', err);
      }
    }
    this.fixPowerDropout = null;
    this.state = 'disconnected';
  }

  teardownConnection(emitEvent) {
    const peripheral = this.peripheral;
    let address;
    if (peripheral) {
      peripheral.off?.('disconnect', this.onDisconnect);
      address = peripheral.address;
    }
    this.peripheral = null;
    if (this.tx) {
      this.tx.off?.('read', this.onReceive);
      this.tx = null;
    }
    this.rx = null;
    this.fixPowerDropout = null;
    this.state = 'disconnected';
    if (emitEvent) {
      this.emit('disconnect', {address});
    }
  }
  /**
   * Get the bike's MAC address.
   * @returns {string} mac address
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
  onReceive(data) {
    /**
     * Data event.
     *
     * @event BikeClient#data
     * @type {buffer}
     */
    this.emit('data', data);

    try {
      const {type, payload} = parse(data);
      if (type === 'stats') {
        const fixed = this.fixPowerDropout(payload);
        if (fixed.power !== payload.power) {
          debuglog(`*** replaced zero power with previous power ${fixed.power}`);
        }
        this.emit(type, fixed);
      }
    } catch (e) {
      if (!/unable to parse message/.test(e)) {
        throw e;
      }
    }
  }

  /**
   * Send data to the bike.
   * @param {buffer} data - raw data encoded in proprietary format.
   */
  async send(data) {
    if (this.state !== 'connected') {
      throw new Error('Not connected');
    }
    await this.rx.writeAsync(data);
  }

  /**
   * Disconnect from the bike.
   */
  async disconnect() {
    const attempt = this.connectionAttempt;
    this.connectionAttempt = null;
    if (attempt && !attempt.cancelled) {
      attempt.cancelled = true;
      attempt.emit('cancel');
    }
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
      debuglog('error disconnecting from Flywheel bike', err);
    }
    const alreadyTornDown = this.peripheral !== peripheral;
    const shouldEmit = this.emitDisconnectEvent;
    this.emitDisconnectEvent = undefined;
    this.teardownConnection(false);
    if (!alreadyTornDown && shouldEmit) {
      this.emit('disconnect', {address: peripheral.address});
    }
  }

  /**
   * Handle bike disconnection.
   * @emits BikeClient#disconnect
   * @private
   */
  onDisconnect() {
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


/**
 * Parse Flywheel protocol message.
 * @param {buffer} data - raw data encoded in proprietary format
 * @returns {object} message - parsed message
 * @returns {string} message.type - message type
 * @returns {object} message.payload - message payload
 */
export function parse(data) {
  if (data.indexOf(STATS_PKT_MAGIC) === 0) {
    // Teaching note: a truncated stats packet must fail gracefully (onReceive
    // only swallows "unable to parse message") instead of throwing RangeError.
    if (data.length < STATS_PKT_IDX_CADENCE + 1) {
      throw new Error('unable to parse message');
    }
    const power = data.readUInt16BE(STATS_PKT_IDX_POWER);
    const cadence = data.readUInt8(STATS_PKT_IDX_CADENCE);
    return {type: 'stats', payload: {power, cadence}};
  }
  throw new Error('unable to parse message');
}


/**
 * Workaround for an issue with BlueZ.
 *
 * The BlueZ stack rejects the bike's request to update connection
 * parameters causing the bike to drop its connection after 30 seconds
 *
 * Tried setting these prior to connecting, to no avail:
 *
 * /sys/debug/kernel/bluetooth/hci0/conn_min_interval
 * /sys/debug/kernel/bluetooth/hci0/conn_max_interval
 * /sys/debug/kernel/bluetooth/hci0/supervision_timeout
 *
 * Tried using noble's HCI_CHANNEL_USER implementation where noble takes
 * exclusive control of the adapter and handles the connection parameters
 * request itself. this works but since it takes exclusive control it
 * prevents bleno from working.
 *
 * The solution here is to run `hcitool lecup` with the bike's preferred
 * connection parameters after the connection is established.
 *
 * @private
 */
async function updateConnectionParameters(peripheral, minInterval, maxInterval, latency, supervisionTimeout) {
  const noble = peripheral._noble;
  if (!noble?._bindings?._hci) {
    debuglog('noble HCI bindings unavailable; skipping connection-parameter workaround');
    return;
  }
  const handle = noble._bindings._handles?.[peripheral.uuid];
  if (handle === undefined) {
    throw new Error('Bluetooth connection handle not found for Flywheel link');
  }
  const cmd = fs.existsSync('/usr/bin/hcitool') ? '/usr/bin/hcitool' : 'hcitool';
  const args = [
    'lecup',
    '--handle', `${handle}`,
    '--min', `${Math.floor(minInterval/1.25)}`,
    '--max', `${Math.floor(maxInterval/1.25)}`,
    '--latency', '0',
    '--timeout', `${Math.floor(supervisionTimeout/10)}`,
  ];
  await execFileAsync(cmd, args, {timeout: HCITOOL_TIMEOUT_MS});
}
