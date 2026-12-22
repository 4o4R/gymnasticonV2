import {EventEmitter} from 'events';
import {createRequire} from 'module';

const require = createRequire(import.meta.url);
const Peripheral = require('@abandonware/noble/lib/peripheral');
const Service = require('@abandonware/noble/lib/service');
const Characteristic = require('@abandonware/noble/lib/characteristic');

function normalizeUuid(uuid) {
  return String(uuid || '').toLowerCase();
}

/**
 * Test double that drives noble's real Peripheral/Service/Characteristic
 * classes with fake GATT bindings. Because Peripheral is the real 1.9.2 class,
 * calling a method noble does not implement (such as the old
 * discoverServicesAndCharacteristicsAsync) fails immediately.
 */
export class FakeGattNoble extends EventEmitter {
  constructor() {
    super();
    this.state = 'poweredOn';
    this.scanStarts = 0;
    this.scanStops = 0;
    this.scanning = false;
    this.peripherals = new Map();
    this.services = new Map();
    this.characteristics = new Map();
    this.connectCalls = new Map();
    this.disconnectCalls = new Map();
    this.deferConnect = false;
    this.deferDiscoverServices = false;
    this.deferSubscribe = false;
    this.pendingConnections = [];
    this.pendingDiscoveries = [];
    this.pendingSubscriptions = [];
  }

  async startScanningAsync() {
    if (this.scanning) {
      throw new Error('scan already in progress');
    }
    this.scanning = true;
    this.scanStarts += 1;
  }

  stopScanning() {
    this.scanning = false;
    this.scanStops += 1;
  }

  createPeripheral({
    id = 'csc-peripheral-1',
    address = 'AA:BB:CC:DD:EE:FF',
    localName = 'CSC Sensor',
    serviceUuids = ['1816'],
    services = null,
  } = {}) {
    const peripheral = new Peripheral(
      this,
      id,
      address,
      'public',
      true,
      {localName, serviceUuids},
      -50
    );
    peripheral.serviceDefinitions = services || [{
      uuid: '1816',
      characteristics: [{uuid: '2a5b', properties: ['notify']}],
    }];
    this.peripherals.set(id, peripheral);
    this.connectCalls.set(id, 0);
    this.disconnectCalls.set(id, 0);
    return peripheral;
  }

  // Peripheral._noble interface -------------------------------------------------
  connect(id) {
    const peripheral = this.peripherals.get(id);
    this.connectCalls.set(id, (this.connectCalls.get(id) || 0) + 1);
    if (this.deferConnect) {
      this.pendingConnections.push({peripheral, id});
      return;
    }
    setImmediate(() => {
      this.completeConnect(peripheral);
    });
  }

  completeConnect(peripheral, error = null) {
    if (!peripheral) return;
    peripheral.state = error ? 'error' : 'connected';
    peripheral.emit('connect', error);
  }

  disconnect(id) {
    const peripheral = this.peripherals.get(id);
    this.disconnectCalls.set(id, (this.disconnectCalls.get(id) || 0) + 1);
    if (peripheral) {
      peripheral.state = 'disconnected';
      peripheral.emit('disconnect');
    }
  }

  discoverServices(id, uuids) {
    const peripheral = this.peripherals.get(id);
    if (this.deferDiscoverServices) {
      this.pendingDiscoveries.push({peripheral, id, uuids});
      return;
    }
    const requested = Array.isArray(uuids) && uuids.length
      ? uuids.map(normalizeUuid)
      : null;
    const discovered = [];
    for (const definition of peripheral.serviceDefinitions) {
      const uuid = normalizeUuid(definition.uuid);
      if (requested && !requested.includes(uuid)) {
        continue;
      }
      const service = new Service(this, id, uuid);
      this.services.set(`${id}|${uuid}`, service);
      discovered.push(service);
    }
    peripheral.services = discovered;
    setImmediate(() => {
      peripheral.emit('servicesDiscover', discovered);
    });
  }

  discoverCharacteristics(peripheralId, serviceUuid, characteristicUuids) {
    const peripheral = this.peripherals.get(peripheralId);
    const normalizedService = normalizeUuid(serviceUuid);
    const requested = Array.isArray(characteristicUuids) && characteristicUuids.length
      ? characteristicUuids.map(normalizeUuid)
      : null;
    const definition = peripheral.serviceDefinitions.find(
      item => normalizeUuid(item.uuid) === normalizedService
    );
    const characteristics = (definition?.characteristics || [])
      .filter(item => !requested || requested.includes(normalizeUuid(item.uuid)))
      .map(item => this.characteristicFor(peripheral, normalizedService, item));
    const service = this.services.get(`${peripheralId}|${normalizedService}`);
    if (service) {
      service.characteristics = characteristics;
      setImmediate(() => service.emit('characteristicsDiscover', characteristics));
    }
  }

  characteristicFor(peripheral, serviceUuid, definition) {
    const uuid = normalizeUuid(definition.uuid);
    const key = `${peripheral.id}|${serviceUuid}|${uuid}`;
    let characteristic = this.characteristics.get(key);
    if (!characteristic) {
      characteristic = new Characteristic(
        this,
        peripheral.id,
        serviceUuid,
        uuid,
        definition.properties || ['notify']
      );
      characteristic.subscribeCalls = 0;
      characteristic.unsubscribeCalls = 0;
      this.characteristics.set(key, characteristic);
    }
    return characteristic;
  }

  notify(peripheralId, serviceUuid, characteristicUuid, enabled) {
    const key = `${peripheralId}|${normalizeUuid(serviceUuid)}|${normalizeUuid(characteristicUuid)}`;
    const characteristic = this.characteristics.get(key);
    if (characteristic) {
      if (enabled) characteristic.subscribeCalls += 1;
      else characteristic.unsubscribeCalls += 1;
    }
    if (this.deferSubscribe && enabled) {
      this.pendingSubscriptions.push({characteristic, enabled});
      return;
    }
    setImmediate(() => {
      if (characteristic) characteristic.emit('notify', enabled);
    });
  }

  // Test helpers ----------------------------------------------------------------
  findCharacteristic(peripheral, serviceUuid = '1816', characteristicUuid = '2a5b') {
    return this.characteristics.get(
      `${peripheral.id}|${normalizeUuid(serviceUuid)}|${normalizeUuid(characteristicUuid)}`
    );
  }

  emitCharacteristicData(peripheral, data, serviceUuid = '1816', characteristicUuid = '2a5b') {
    const characteristic = this.findCharacteristic(peripheral, serviceUuid, characteristicUuid);
    if (!characteristic) {
      throw new Error('characteristic has not been discovered');
    }
    characteristic.emit('data', data, false);
  }

  emitPeripheralDisconnect(peripheral) {
    peripheral.state = 'disconnected';
    peripheral.emit('disconnect');
  }
}

export function cscFrame({
  flags,
  wheelRevolutions = 0,
  wheelEventTime = 0,
  crankRevolutions = 0,
  crankEventTime = 0,
}) {
  const hasWheel = Boolean(flags & 0x01);
  const hasCrank = Boolean(flags & 0x02);
  const buffer = Buffer.alloc(1 + (hasWheel ? 6 : 0) + (hasCrank ? 4 : 0));
  buffer[0] = flags;
  let offset = 1;
  if (hasWheel) {
    buffer.writeUInt32LE(wheelRevolutions >>> 0, offset);
    buffer.writeUInt16LE(wheelEventTime & 0xffff, offset + 4);
    offset += 6;
  }
  if (hasCrank) {
    buffer.writeUInt16LE(crankRevolutions & 0xffff, offset);
    buffer.writeUInt16LE(crankEventTime & 0xffff, offset + 2);
  }
  return buffer;
}

export function flush() {
  return new Promise(resolve => setImmediate(resolve));
}

export async function flushUntil(predicate, attempts = 20) {
  for (let i = 0; i < attempts; i += 1) {
    if (predicate()) return true;
    await flush();
  }
  return predicate();
}

export const silentLogger = {log() {}, warn() {}, error() {}};
