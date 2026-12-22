import {EventEmitter} from 'events';
import {scan} from '../util/ble-scan.js';
import {tryMacAddress} from '../util/mac-address.js';
import {connectWithTimeout, disconnectPeripheral} from '../util/noble-wrapper.js';
import {loadDependency, toDefaultExport} from '../util/optional-deps.js';
import {FTMS_SERVICE_UUID, INDOOR_BIKE_DATA_UUID, IndoorBikeDataAssembler, parseIndoorBikeData} from './ftms-indoor-bike.js';

export const IC4_LOCALNAME = 'IC Bike';

export function matchesIc4OrSchwinn290(peripheral) {
  const name = (peripheral?.advertisement?.localName || '').toLowerCase();
  if (!name) {
    return false;
  }
  if (name === IC4_LOCALNAME.toLowerCase()) {
    return true;
  }
  return name === 'ftms-bike' || (name.includes('schwinn') && name.includes('290'));
}

const debugModule = loadDependency('debug', '../../stubs/debug.cjs', import.meta);
const debuglog = toDefaultExport(debugModule)('gym:bikes:ic4');

/**
 * Handles communication with Schwinn IC4 indoor training bike using the standard
 * Bluetooth LE GATT Fitness Machine Service. Zwift already supports this service
 * but you may still want to run it through Gymnasticon to adjust the bike's
 * inaccurate power values.
 */
export class Ic4BikeClient extends EventEmitter {
  /**
   * Create a Ic4BikeClient instance.
   * @param {Noble} noble - a Noble instance.
   * @param {function} filter - filter to specify bike when more than one is present
   */
  constructor(noble, filter, options = {}) {
    super();
    this.noble = noble;
    this.filter = filter;
    this.state = 'disconnected';
    // Autodetect already matched a peripheral; reuse it instead of scanning again.
    this.preDiscoveredPeripheral = options.peripheral || null;
    this.connectionAttempt = null;
    this.indoorBikeDataAssembler = new IndoorBikeDataAssembler();
    this.emitDisconnectEvent = undefined;
    this.onReceive = this.onReceive.bind(this);
    this.onDisconnect = this.onDisconnect.bind(this);
  }

  /**
   * Establish a connection to the bike's Bluetooth LE GATT Fitness Machine Service.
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
      attempt.once('cancel', () => reject(new Error('IC4 connection cancelled')));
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
    const scanOptions = {
      allowDuplicates: false,
      active: true,
      cancellation: attempt,
    };
    const preDiscovered = this.preDiscoveredPeripheral;
    this.preDiscoveredPeripheral = null;
    // Many consoles omit FTMS from their advertisement; rely on the name/address filter instead.
    const peripheral = preDiscovered && this.filter(preDiscovered)
      ? preDiscovered
      : await scan(this.noble, null, this.filter, scanOptions);
    this.throwIfCancelled(attempt);
    if (!peripheral) {
      throw new Error('Unable to find IC4 bike');
    }
    this.peripheral = peripheral;
    // Teaching note: noble's connectAsync is util.promisify(connect) and
    // connect() only accepts a callback, so no options object may be passed.
    // The 10s connect budget is enforced by connectWithTimeout() instead.
    await connectWithTimeout(this.peripheral);
    this.throwIfCancelled(attempt);
    this.peripheral.on('disconnect', this.onDisconnect);

    // discover services/characteristics
    const {characteristics} = await this.peripheral.discoverSomeServicesAndCharacteristicsAsync(
      [FTMS_SERVICE_UUID], [INDOOR_BIKE_DATA_UUID]);
    this.throwIfCancelled(attempt);
    const [indoorBikeData] = characteristics || [];
    if (!indoorBikeData) {
      throw new Error('FTMS Indoor Bike Data characteristic not found');
    }
    this.indoorBikeData = indoorBikeData;

    // subscribe to receive data
    this.indoorBikeData.on('data', this.onReceive);

    // Workaround for enabling notifications on the IC4 bike.
    //
    // Characteristic notifications are enabled by setting bit 0 of the Client
    // Characteristic Configuration Descriptor (CCCD) to 1.
    //
    // Using the hci-socket bindings, noble's subscribeAsync() translates to:
    //
    // => ATT Read By Type Request    # get cccd handle and value
    // <= ATT Read By Type Response
    // => ATT Write Request           # set new value with bit 0 set to 1
    //
    // However the IC4 bike never sends the Read By Type Response.
    //
    // So the workaround below does this instead:
    //
    // => ATT Find Info Request       # get all descriptor handles
    // <= ATT Find Info Response
    // => ATT Write Request           # set value to 1 (0100 uint16le)
    //
    //await this.indoorBikeData.subscribeAsync(); // doesn't work
    await this.enableNotifications();
    this.throwIfCancelled(attempt);

    this.state = 'connected';
  }

  throwIfCancelled(attempt) {
    if (attempt.cancelled || this.connectionAttempt !== attempt) {
      throw new Error('IC4 connection cancelled');
    }
  }

  async enableNotifications() {
    let written = false;
    let primaryError;
    try {
      await this.indoorBikeData.discoverDescriptorsAsync();
      const cccd = (this.indoorBikeData.descriptors || []).find(d => String(d.uuid).toLowerCase() === '2902');
      if (cccd) {
        await cccd.writeValueAsync(Buffer.from([1, 0])); // 0100 <- enable notifications
        written = true;
      }
    } catch (error) {
      primaryError = error;
      debuglog('IC4 CCCD workaround failed; falling back to subscribeAsync', error);
    }
    if (written) {
      return;
    }
    if (typeof this.indoorBikeData.subscribeAsync === 'function') {
      try {
        await this.indoorBikeData.subscribeAsync();
        return;
      } catch (error) {
        primaryError = error;
      }
    }
    const detail = primaryError?.message || 'no CCCD descriptor and subscribeAsync failed';
    throw new Error(`Unable to enable IC4 notifications: ${detail}`);
  }

  async cleanupFailedConnect() {
    const peripheral = this.peripheral;
    this.connectionAttempt = null;
    this.emitDisconnectEvent = undefined;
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
        debuglog('error releasing IC4 bike after failed connect', err);
      }
    }
    this.indoorBikeDataAssembler.reset();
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
    if (this.indoorBikeData) {
      this.indoorBikeData.off?.('data', this.onReceive);
      this.indoorBikeData = null;
    }
    this.indoorBikeDataAssembler.reset();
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
      const record = this.indoorBikeDataAssembler.push(data);
      if (!record) return; // More Data means the console has not finished this measurement.
      const payload = formatStats(record);
      this.emit('stats', payload); // Forward the parsed stats so downstream services can consume speed when present.
    } catch (e) {
      if (!/unable to parse message/.test(e)) {
        throw e;
      }
    }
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
      debuglog('error disconnecting from IC4 bike', err);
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
 * Parse Indoor Bike Data characteristic value.
 * @param {buffer} data - raw characteristic value.
 * @returns {object} message - parsed message
 * @returns {number} [message.power] - instantaneous power (watts), absent when the bike omits it
 * @returns {number} [message.cadence] - instantaneous cadence (rpm), absent when the bike omits it
 * @returns {number} [message.speed] - instantaneous speed (m/s), absent when the bike omits it
 */
export function parse(data) {
  // Teaching note: the flag-driven Indoor Bike Data walk is shared with the
  // IC8/C6 clients (src/bikes/ftms-indoor-bike.js). This wrapper keeps the
  // long-standing IC4 contract of always returning power/cadence keys, with
  // undefined meaning "the flag said the field is absent".
  return formatStats(parseIndoorBikeData(data));
}

function formatStats(parsed) {
  const message = {power: parsed.power, cadence: parsed.cadence};
  if (parsed.speed !== undefined) {
    message.speed = parsed.speed;
  }
  return message;
}
