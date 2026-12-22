import test from '../support/tape.js';
import {CadenceSensorClient} from '../../cadence/cadence-sensor-client.js';
import {SpeedSensorClient} from '../../speed/speed-sensor-client.js';
import {MAX_PLAUSIBLE_CADENCE_RPM} from '../../util/csc-sensor-client.js';
import {BluetoothConnectionManager} from '../../util/connection-manager.js';
import {
  FakeGattNoble,
  cscFrame,
  flush,
  silentLogger,
} from '../speed/csc-test-helpers.js';

function createClient(options = {}) {
  const noble = new FakeGattNoble();
  return {
    noble,
    client: new CadenceSensorClient(noble, {
      logger: silentLogger,
      scanCoordinator: {acquire: async () => true, release: async () => false},
      statTimeout: 0,
      ...options,
    }),
  };
}

function collectStats(client) {
  const stats = [];
  client.on('stats', value => stats.push(value));
  return stats;
}

test('CadenceSensorClient uses standard CSC UUID defaults and sensible filters', t => {
  const defaults = createClient();
  t.equal(defaults.client.serviceUuid, '1816', 'defaults to the standard CSC service');
  t.equal(defaults.client.characteristicUuid, '2a5b', 'defaults to the standard CSC measurement characteristic');
  t.equal(defaults.client.matchesFilter({advertisement: {serviceUuids: ['1816']}}), true, 'matches a standard CSC advertiser');
  t.equal(defaults.client.matchesFilter({advertisement: {serviceUuids: ['181B']}}), false, 'does not match the legacy cadence service');
  t.equal(
    defaults.client.matchesFilter({advertisement: {localName: 'GymnasticonV2', serviceUuids: ['1816']}}),
    false,
    'excludes Gymnasticon own advertisement by default'
  );

  const custom = createClient({serviceUuid: 'ABCD', characteristicUuid: '1234'});
  t.equal(custom.client.serviceUuid, 'abcd', 'normalizes the service UUID override');
  t.equal(custom.client.characteristicUuid, '1234', 'honours the characteristic UUID override');
  t.equal(custom.client.matchesFilter({advertisement: {serviceUuids: ['abcd']}}), true, 'matches the overridden service UUID');

  const named = createClient({deviceName: 'Wahoo Cadence'});
  t.equal(
    named.client.matchesFilter({advertisement: {localName: 'Wahoo Cadence Sensor', serviceUuids: ['1816']}}),
    true,
    'requires both matching name and CSC service'
  );
  t.equal(
    named.client.matchesFilter({advertisement: {localName: 'Wahoo Cadence Sensor'}}),
    false,
    'a named device must still advertise the CSC service UUID'
  );
  t.equal(
    named.client.matchesFilter({advertisement: {localName: 'Other Sensor', serviceUuids: ['1816']}}),
    false,
    'rejects a different CSC device when a name is configured'
  );
  t.end();
});

test('CadenceSensorClient parses crank-only CSC measurements and calculates cadence', t => {
  const {client} = createClient();
  const stats = collectStats(client);

  client.onCadenceData(cscFrame({flags: 0x02, crankRevolutions: 5, crankEventTime: 1024}));
  t.equal(stats.length, 1, 'emits stats for the first crank sample');
  t.equal(stats[0].crankRevolutions, 5, 'reports cumulative crank revolutions');
  t.equal(stats[0].revolutionsSinceLastEvent, 0, 'has no delta without a previous sample');
  t.equal(stats[0].timeSinceLastEvent, 0, 'has no interval without a previous sample');
  t.equal(stats[0].cadenceRpm, 0, 'does not invent cadence without a previous sample');
  t.equal(typeof stats[0].timestamp, 'number', 'includes a timestamp');

  client.onCadenceData(cscFrame({flags: 0x02, crankRevolutions: 6, crankEventTime: 1536}));
  t.equal(stats[1].revolutionsSinceLastEvent, 1, 'computes the crank revolution delta');
  t.equal(stats[1].timeSinceLastEvent, 0.5, 'interprets event time in 1/1024 second units');
  t.equal(stats[1].cadenceRpm, 120, 'converts revolutions per second to RPM');

  client.onCadenceData(cscFrame({flags: 0x02, crankRevolutions: 7, crankEventTime: 2136}));
  t.equal(stats[2].timeSinceLastEvent, 600 / 1024, 'keeps fractional event intervals');
  t.equal(stats[2].cadenceRpm, 102, 'rounds cadence to whole RPM');
  t.end();
});

test('CadenceSensorClient skips wheel data in combined wheel+crank frames', t => {
  const {client} = createClient();
  const stats = collectStats(client);

  client.onCadenceData(cscFrame({
    flags: 0x03,
    wheelRevolutions: 0x11223344,
    wheelEventTime: 0x5566,
    crankRevolutions: 9,
    crankEventTime: 2048,
  }));
  t.equal(stats[0].crankRevolutions, 9, 'reads crank revolutions after the 6 wheel bytes');

  client.onCadenceData(cscFrame({
    flags: 0x03,
    wheelRevolutions: 0x01020304,
    wheelEventTime: 0x0506,
    crankRevolutions: 10,
    crankEventTime: 3072,
  }));
  t.equal(stats[1].crankRevolutions, 10, 'continues reading crank revolutions at offset 7');
  t.equal(stats[1].revolutionsSinceLastEvent, 1, 'uses only crank revolutions for the delta');
  t.equal(stats[1].timeSinceLastEvent, 1, 'uses only crank event time for the interval');
  t.equal(stats[1].cadenceRpm, 60, 'computes cadence from the crank fields');
  t.end();
});

test('CadenceSensorClient ignores wheel-only frames, missing flags, and malformed frames', t => {
  const {client} = createClient();
  const stats = collectStats(client);

  client.onCadenceData(cscFrame({flags: 0x01, wheelRevolutions: 42, wheelEventTime: 2048}));
  client.onCadenceData(cscFrame({flags: 0x00}));
  client.onCadenceData(Buffer.alloc(0));
  client.onCadenceData(null);
  client.onCadenceData([0x02, 1, 2, 3, 4]);
  client.onCadenceData(Buffer.from([0x02]));
  client.onCadenceData(Buffer.from([0x02, 0x01, 0x02, 0x03]));
  client.onCadenceData(Buffer.from([0x03, 0x01, 0x00, 0x00, 0x00, 0xe8, 0x03]));

  t.equal(stats.length, 0, 'no stats are emitted for ignored or truncated frames');

  client.onCadenceData(cscFrame({flags: 0x02, crankRevolutions: 4, crankEventTime: 1024}));
  t.equal(stats.length, 1, 'a valid frame still parses after ignored frames');
  t.equal(stats[0].crankRevolutions, 4, 'parser state was not corrupted by ignored frames');
  t.end();
});

test('CadenceSensorClient ignores unchanged duplicate notifications instead of flickering to zero', t => {
  const {client} = createClient();
  const stats = collectStats(client);

  const first = cscFrame({flags: 0x02, crankRevolutions: 5, crankEventTime: 1024});
  const second = cscFrame({flags: 0x02, crankRevolutions: 6, crankEventTime: 1536});
  client.onCadenceData(first);
  client.onCadenceData(second);
  t.equal(stats.length, 2, 'first and changed samples emit stats');

  client.onCadenceData(second);
  t.equal(stats.length, 2, 'a repeated unchanged notification does not emit a 0 RPM flicker');
  t.equal(stats[1].cadenceRpm, 120, 'the last real cadence is preserved');

  client.onCadenceData(cscFrame({flags: 0x02, crankRevolutions: 7, crankEventTime: 2048}));
  t.equal(stats.length, 3, 'the next changed notification resumes stats');
  t.end();
});

test('CadenceSensorClient handles event-time and crank-revolution wraparound', t => {
  const {client} = createClient();
  const stats = collectStats(client);

  client.onCadenceData(cscFrame({flags: 0x02, crankRevolutions: 65535, crankEventTime: 65000}));
  client.onCadenceData(cscFrame({flags: 0x02, crankRevolutions: 2, crankEventTime: 1000}));

  t.equal(stats[1].revolutionsSinceLastEvent, 3, 'wraps the 16-bit crank revolution counter');
  t.equal(stats[1].timeSinceLastEvent, 1.5, 'wraps the 16-bit event timer');
  t.equal(stats[1].cadenceRpm, 120, 'computes cadence across the wraparound');
  t.end();
});

test('CadenceSensorClient rejects backwards and implausibly large counter deltas', t => {
  const {client} = createClient();
  const stats = collectStats(client);

  client.onCadenceData(cscFrame({flags: 0x02, crankRevolutions: 1000, crankEventTime: 1024}));
  client.onCadenceData(cscFrame({flags: 0x02, crankRevolutions: 0, crankEventTime: 2048}));
  t.equal(stats.length, 1, 'implausible crank reset is ignored without emitting a fake zero');

  client.onCadenceData(cscFrame({flags: 0x02, crankRevolutions: 1, crankEventTime: 3072}));
  t.equal(stats[1].cadenceRpm, 60, 'cadence resumes from the reset baseline');

  client.onCadenceData(cscFrame({flags: 0x02, crankRevolutions: 3, crankEventTime: 3073}));
  t.equal(stats.length, 2, 'impossible cadence in one tick is ignored');
  client.onCadenceData(cscFrame({flags: 0x02, crankRevolutions: 5, crankEventTime: 3073}));
  t.equal(stats.length, 2, 'a jump with zero elapsed event time is also ignored');
  t.ok(stats.every(item => item.cadenceRpm <= MAX_PLAUSIBLE_CADENCE_RPM), 'never exceeds the plausible cadence limit');
  t.end();
});

test('CadenceSensorClient connects using noble real Peripheral API', async t => {
  const noble = new FakeGattNoble();
  const peripheral = noble.createPeripheral({localName: 'Wahoo Cadence'});
  t.equal(typeof peripheral.discoverSomeServicesAndCharacteristicsAsync, 'function', 'real noble exposes the CSC discovery API');
  t.equal(typeof peripheral.discoverServicesAndCharacteristicsAsync, 'undefined', 'the invented method does not exist on real noble');

  const client = new CadenceSensorClient(noble, {
    logger: silentLogger,
    scanCoordinator: {acquire: async () => true, release: async () => false},
    statTimeout: 0,
  });
  const stats = collectStats(client);
  const connecting = client.connect();
  await flush();
  noble.emit('discover', peripheral);
  await connecting;

  t.equal(client.isConnected, true, 'cadence client connects through real CSC discovery');
  const characteristic = noble.findCharacteristic(peripheral);
  t.equal(characteristic.subscribeCalls, 1, 'subscribes to CSC measurement');

  noble.emitCharacteristicData(peripheral, cscFrame({flags: 0x02, crankRevolutions: 5, crankEventTime: 1024}));
  noble.emitCharacteristicData(peripheral, cscFrame({flags: 0x02, crankRevolutions: 6, crankEventTime: 1536}));
  t.equal(stats.length, 2, 'notifications reach the cadence parser');
  t.equal(stats[1].cadenceRpm, 120, 'cadence is calculated');

  await client.disconnect();
  t.equal(characteristic.unsubscribeCalls, 1, 'unsubscribes on disconnect');
  t.equal(noble.disconnectCalls.get(peripheral.id), 1, 'releases the physical link');
  t.end();
});

test('combined wheel+crank sensor is shared by speed and cadence clients', async t => {
  const noble = new FakeGattNoble();
  const peripheral = noble.createPeripheral({localName: 'Wahoo Combined'});
  const coordinator = {acquire: async () => true, release: async () => false};
  const connectionManager = new BluetoothConnectionManager(noble, {timeout: 1000, maxRetries: 1});
  const speed = new SpeedSensorClient(noble, {
    logger: silentLogger, scanCoordinator: coordinator, connectionManager, statTimeout: 0,
  });
  const cadence = new CadenceSensorClient(noble, {
    logger: silentLogger, scanCoordinator: coordinator, connectionManager, statTimeout: 0,
  });
  const speedStats = collectStats(speed);
  const cadenceStats = collectStats(cadence);

  const speedConnecting = speed.connect();
  await flush();
  noble.emit('discover', peripheral);
  await speedConnecting;
  t.equal(noble.connectCalls.get(peripheral.id), 1, 'speed client opens the physical link');

  const cadenceConnecting = cadence.connect();
  await flush();
  noble.emit('discover', peripheral);
  await cadenceConnecting;
  t.equal(cadence.isConnected, true, 'cadence client joins the combined sensor');
  t.equal(noble.connectCalls.get(peripheral.id), 1, 'cadence does not open or steal a second physical link');
  const characteristic = noble.findCharacteristic(peripheral);
  t.equal(characteristic.subscribeCalls, 1, 'characteristic is subscribed only once');
  t.equal(characteristic.listenerCount('data'), 2, 'both clients receive CSC notifications');

  noble.emitCharacteristicData(peripheral, cscFrame({
    flags: 0x03, wheelRevolutions: 10, wheelEventTime: 1024, crankRevolutions: 5, crankEventTime: 1024,
  }));
  noble.emitCharacteristicData(peripheral, cscFrame({
    flags: 0x03, wheelRevolutions: 12, wheelEventTime: 2048, crankRevolutions: 6, crankEventTime: 1536,
  }));
  t.equal(speedStats.length, 2, 'speed client receives shared notifications');
  t.ok(Math.abs(speedStats[1].speedMps - 4.2) < 1e-9, 'speed is computed from shared frames');
  t.equal(cadenceStats.length, 2, 'cadence client receives shared notifications');
  t.equal(cadenceStats[1].cadenceRpm, 120, 'cadence is computed from shared frames');

  await speed.disconnect();
  t.equal(cadence.isConnected, true, 'cadence keeps the shared link alive');
  t.equal(noble.disconnectCalls.get(peripheral.id), 0, 'speed release does not disconnect cadence link');
  t.equal(characteristic.unsubscribeCalls, 0, 'speed release does not unsubscribe cadence');

  noble.emitCharacteristicData(peripheral, cscFrame({
    flags: 0x03, wheelRevolutions: 14, wheelEventTime: 3072, crankRevolutions: 7, crankEventTime: 2048,
  }));
  t.equal(cadenceStats.length, 3, 'cadence still receives frames after speed client stops');

  await cadence.disconnect();
  t.equal(characteristic.unsubscribeCalls, 1, 'last client unsubscribes');
  t.equal(noble.disconnectCalls.get(peripheral.id), 1, 'last client releases the physical link');
  t.equal(characteristic.listenerCount('data'), 0, 'no listeners remain');
  t.end();
});

test('CSC release bounds a silent unsubscribe so shutdown and reconnect cannot hang', async t => {
  const noble = new FakeGattNoble();
  const peripheral = noble.createPeripheral({localName: 'Wahoo Speed'});
  const client = new SpeedSensorClient(noble, {
    logger: silentLogger,
    scanCoordinator: {acquire: async () => true, release: async () => false},
    statTimeout: 0,
    unsubscribeTimeoutMs: 20,
  });
  const connecting = client.connect();
  await flush();
  noble.emit('discover', peripheral);
  await connecting;
  const characteristic = noble.findCharacteristic(peripheral);
  characteristic.unsubscribeAsync = () => new Promise(() => {});
  const started = Date.now();
  await client.disconnect();
  t.ok(Date.now() - started < 1000, 'disconnect completes even when unsubscribe never resolves');
  t.equal(noble.disconnectCalls.get(peripheral.id), 1, 'physical link is still released');
  t.equal(client.isConnected, false, 'client state is cleared');
  t.end();
});

test('separate speed-only and cadence-only CSC sensors do not trap the second client on the wrong link', async t => {
  const noble = new FakeGattNoble();
  const speedPeripheral = noble.createPeripheral({id: 'speed-only', localName: 'Wahoo RPM Speed'});
  const cadencePeripheral = noble.createPeripheral({id: 'cadence-only', localName: 'Wahoo RPM Cadence'});
  const coordinator = {acquire: async () => true, release: async () => false};
  const options = {
    logger: silentLogger,
    scanCoordinator: coordinator,
    statTimeout: 0,
    connectTimeout: 0.05,
    retryDelay: 60000,
  };
  const speed = new SpeedSensorClient(noble, options);
  const cadence = new CadenceSensorClient(noble, options);

  const speedConnecting = speed.connect();
  await flush();
  noble.emit('discover', speedPeripheral);
  await speedConnecting;
  noble.emitCharacteristicData(speedPeripheral, cscFrame({
    flags: 0x01,
    wheelRevolutions: 10,
    wheelEventTime: 1024,
  }));

  const cadenceConnecting = cadence.connect();
  await flush();
  noble.emit('discover', cadencePeripheral);
  await cadenceConnecting;

  t.equal(speed.isConnected, true, 'speed sensor remains connected');
  t.equal(cadence.isConnected, true, 'cadence client connects to its own sensor');
  t.equal(cadence.peripheral?.id, 'cadence-only', 'cadence skips the wheel-only endpoint and scans for its sensor');
  t.equal(noble.connectCalls.get('speed-only'), 1, 'speed link is not stolen or reopened');
  t.equal(noble.connectCalls.get('cadence-only'), 1, 'second physical link is opened for the cadence sensor');
  await speed.disconnect();
  await cadence.disconnect();
  t.end();
});

test('combined wheel+crank sensor joins the live link after it stops advertising', async t => {
  const noble = new FakeGattNoble();
  const peripheral = noble.createPeripheral({localName: 'Wahoo Combined'});
  const coordinator = {acquire: async () => true, release: async () => false};
  const connectionManager = new BluetoothConnectionManager(noble, {timeout: 1000, maxRetries: 1});
  const options = {
    logger: silentLogger,
    scanCoordinator: coordinator,
    connectionManager,
    statTimeout: 0,
    connectTimeout: 0.05,
    retryDelay: 60000,
  };
  const speed = new SpeedSensorClient(noble, options);
  const cadence = new CadenceSensorClient(noble, options);

  const speedConnecting = speed.connect();
  await flush();
  noble.emit('discover', peripheral);
  await speedConnecting;
  t.equal(speed.isConnected, true, 'speed client connected while the sensor advertised');

  // Do not emit another discover event: the combined sensor has gone silent on
  // the advertising channels now that the physical link is open.
  const started = Date.now();
  await cadence.connect();
  t.equal(cadence.isConnected, true, 'cadence client joins the existing CSC link without scanning');
  t.ok(Date.now() - started < 40, 'cadence does not wait for a discover timeout');
  t.equal(noble.connectCalls.get(peripheral.id), 1, 'one physical connection is used for both sensors');

  await speed.disconnect();
  await cadence.disconnect();
  t.end();
});