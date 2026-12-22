import test from '../support/tape.js';
import {SpeedSensorClient} from '../../speed/speed-sensor-client.js';
import {MAX_PLAUSIBLE_SPEED_MPS} from '../../util/csc-sensor-client.js';
import {
  FakeGattNoble,
  cscFrame,
  flush,
  flushUntil,
  silentLogger,
} from './csc-test-helpers.js';

function createClient(options = {}) {
  const noble = new FakeGattNoble();
  return {
    noble,
    client: new SpeedSensorClient(noble, {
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

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

test('SpeedSensorClient uses standard CSC UUID defaults and sensible filters', t => {
  const defaults = createClient();
  t.equal(defaults.client.serviceUuid, '1816', 'defaults to the standard CSC service');
  t.equal(defaults.client.characteristicUuid, '2a5b', 'defaults to the standard CSC measurement characteristic');
  t.equal(defaults.client.matchesFilter({advertisement: {serviceUuids: ['1816']}}), true, 'matches a standard CSC advertiser');
  t.equal(defaults.client.matchesFilter({advertisement: {serviceUuids: ['181A']}}), false, 'does not match the legacy speed service');
  t.equal(
    defaults.client.matchesFilter({advertisement: {localName: 'GymnasticonV2', serviceUuids: ['1816']}}),
    false,
    'excludes Gymnasticon own advertisement by default'
  );

  const custom = createClient({serviceUuid: 'ABCD', characteristicUuid: '1234'});
  t.equal(custom.client.serviceUuid, 'abcd', 'normalizes the service UUID override');
  t.equal(custom.client.characteristicUuid, '1234', 'honours the characteristic UUID override');
  t.equal(custom.client.matchesFilter({advertisement: {serviceUuids: ['abcd']}}), true, 'matches the overridden service UUID');

  const named = createClient({deviceName: 'Wahoo Speed'});
  t.equal(
    named.client.matchesFilter({advertisement: {localName: 'Wahoo Speed Sensor', serviceUuids: ['1816']}}),
    true,
    'requires both matching name and CSC service'
  );
  t.equal(
    named.client.matchesFilter({advertisement: {localName: 'Wahoo Speed Sensor'}}),
    false,
    'a named device must still advertise the CSC service UUID'
  );
  t.equal(
    named.client.matchesFilter({advertisement: {localName: 'Other Sensor', serviceUuids: ['1816']}}),
    false,
    'rejects a different CSC device when a name is configured'
  );

  const excluded = createClient({excludeLocalNames: 'bridge'});
  t.equal(
    excluded.client.matchesFilter({advertisement: {localName: 'My BRIDGE Sensor', serviceUuids: ['1816']}}),
    false,
    'case-insensitively excludes configured local-name substrings'
  );
  t.end();
});

test('SpeedSensorClient parses wheel-only CSC measurements and computes speed', t => {
  const {client} = createClient();
  const stats = collectStats(client);

  client.onSpeedData(cscFrame({flags: 0x01, wheelRevolutions: 10, wheelEventTime: 1024}));
  t.equal(stats.length, 1, 'emits stats for the first wheel sample');
  t.equal(stats[0].wheelRevolutions, 10, 'reports cumulative wheel revolutions');
  t.equal(stats[0].revolutionsSinceLastEvent, 0, 'has no delta without a previous sample');
  t.equal(stats[0].timeSinceLastEvent, 0, 'has no interval without a previous sample');
  t.equal(stats[0].speedMps, 0, 'does not invent speed without a previous sample');
  t.equal(typeof stats[0].timestamp, 'number', 'includes a timestamp');

  client.onSpeedData(cscFrame({flags: 0x01, wheelRevolutions: 12, wheelEventTime: 2048}));
  t.equal(stats.length, 2, 'emits stats for the second wheel sample');
  t.equal(stats[1].revolutionsSinceLastEvent, 2, 'computes the revolution delta');
  t.equal(stats[1].timeSinceLastEvent, 1, 'interprets event time in 1/1024 second units');
  t.ok(Math.abs(stats[1].speedMps - 4.2) < 1e-9, 'uses the default 2.1m wheel circumference');

  client.onSpeedData(cscFrame({flags: 0x01, wheelRevolutions: 13, wheelEventTime: 2560}));
  t.equal(stats[2].timeSinceLastEvent, 0.5, 'handles sub-second event intervals');
  t.ok(Math.abs(stats[2].speedMps - 4.2) < 1e-9, 'calculates speed over the measured interval');
  t.end();
});

test('SpeedSensorClient parses wheel data from combined wheel+crank frames', t => {
  const {client} = createClient();
  const stats = collectStats(client);

  client.onSpeedData(cscFrame({
    flags: 0x03,
    wheelRevolutions: 20,
    wheelEventTime: 4096,
    crankRevolutions: 500,
    crankEventTime: 3000,
  }));
  t.equal(stats[0].wheelRevolutions, 20, 'reads wheel revolutions before the crank fields');

  client.onSpeedData(cscFrame({
    flags: 0x03,
    wheelRevolutions: 23,
    wheelEventTime: 5120,
    crankRevolutions: 505,
    crankEventTime: 3500,
  }));
  t.equal(stats[1].revolutionsSinceLastEvent, 3, 'uses only wheel revolutions for the delta');
  t.equal(stats[1].timeSinceLastEvent, 1, 'uses only wheel event time for the interval');
  t.ok(Math.abs(stats[1].speedMps - 6.3) < 1e-9, 'computes speed from the wheel fields');
  t.end();
});

test('SpeedSensorClient ignores frames without wheel data and malformed frames', t => {
  const {client} = createClient();
  const stats = collectStats(client);

  client.onSpeedData(cscFrame({flags: 0x02, crankRevolutions: 10, crankEventTime: 1024}));
  client.onSpeedData(cscFrame({flags: 0x00}));
  client.onSpeedData(Buffer.alloc(0));
  client.onSpeedData(null);
  client.onSpeedData([0x01, 0, 0, 0, 0, 0, 0]);
  client.onSpeedData(Buffer.from([0x01]));
  client.onSpeedData(Buffer.from([0x01, 0x01, 0x02, 0x03, 0x04, 0x05]));
  client.onSpeedData(Buffer.from([0x03, 0x01, 0x02, 0x03, 0x04, 0x05]));

  t.equal(stats.length, 0, 'no stats are emitted for invalid or truncated frames');

  client.onSpeedData(cscFrame({flags: 0x01, wheelRevolutions: 4, wheelEventTime: 1024}));
  t.equal(stats.length, 1, 'a valid frame still parses after ignored frames');
  t.equal(stats[0].wheelRevolutions, 4, 'parser state was not corrupted by ignored frames');
  t.end();
});

test('SpeedSensorClient ignores unchanged duplicate notifications instead of flickering to zero', t => {
  const {client} = createClient();
  const stats = collectStats(client);

  const second = cscFrame({flags: 0x01, wheelRevolutions: 11, wheelEventTime: 1536});
  client.onSpeedData(cscFrame({flags: 0x01, wheelRevolutions: 10, wheelEventTime: 1024}));
  client.onSpeedData(second);
  t.equal(stats.length, 2, 'first and changed samples emit stats');
  const speed = stats[1].speedMps;

  client.onSpeedData(second);
  client.onSpeedData(second);
  t.equal(stats.length, 2, 'repeated unchanged notifications do not emit a fake 0 speed');
  t.ok(Math.abs(stats[1].speedMps - speed) < 1e-9, 'the last real speed is preserved');

  client.onSpeedData(cscFrame({flags: 0x01, wheelRevolutions: 12, wheelEventTime: 2048}));
  t.equal(stats.length, 3, 'the next changed notification resumes stats');
  t.end();
});

test('SpeedSensorClient handles event-time and wheel-revolution wraparound', t => {
  const {client} = createClient();
  const stats = collectStats(client);

  client.onSpeedData(cscFrame({flags: 0x01, wheelRevolutions: 0xFFFFFFFE, wheelEventTime: 65000}));
  client.onSpeedData(cscFrame({flags: 0x01, wheelRevolutions: 1, wheelEventTime: 1000}));

  t.equal(stats[1].revolutionsSinceLastEvent, 3, 'wraps the 32-bit revolution counter');
  t.equal(stats[1].timeSinceLastEvent, 1.5, 'wraps the 16-bit event timer');
  t.ok(Math.abs(stats[1].speedMps - 4.2) < 1e-9, 'computes speed across the wraparound');
  t.end();
});

test('SpeedSensorClient rejects backwards and implausibly large counter deltas', t => {
  const {client} = createClient();
  const stats = collectStats(client);

  client.onSpeedData(cscFrame({flags: 0x01, wheelRevolutions: 1000, wheelEventTime: 1024}));
  client.onSpeedData(cscFrame({flags: 0x01, wheelRevolutions: 0, wheelEventTime: 2048}));
  t.equal(stats.length, 1, 'implausible counter reset is ignored without emitting a fake zero');
  t.equal(stats[0].speedMps, 0, 'the previous baseline sample remains the last emitted stats');

  client.onSpeedData(cscFrame({flags: 0x01, wheelRevolutions: 1, wheelEventTime: 3072}));
  t.equal(stats.length, 2, 'speed resumes from the new baseline');
  t.ok(Math.abs(stats[1].speedMps - 2.1) < 1e-9, 'uses the post-reset delta');

  client.onSpeedData(cscFrame({flags: 0x01, wheelRevolutions: 3, wheelEventTime: 3073}));
  t.equal(stats.length, 2, 'an impossible 2 revolutions in one 1/1024s tick is ignored');
  client.onSpeedData(cscFrame({flags: 0x01, wheelRevolutions: 5, wheelEventTime: 3073}));
  t.equal(stats.length, 2, 'a jump with zero elapsed event time is also ignored');
  t.ok(stats.every(item => item.speedMps <= MAX_PLAUSIBLE_SPEED_MPS), 'no implausible speed escapes');
  t.end();
});

test('SpeedSensorClient honours the wheelCircumferenceM option', t => {
  const {client} = createClient({wheelCircumferenceM: 2.0});
  const stats = collectStats(client);

  client.onSpeedData(cscFrame({flags: 0x01, wheelRevolutions: 1, wheelEventTime: 1024}));
  client.onSpeedData(cscFrame({flags: 0x01, wheelRevolutions: 2, wheelEventTime: 2048}));

  t.ok(Math.abs(stats[1].speedMps - 2.0) < 1e-9, 'uses the configured wheel circumference');
  t.end();
});

test('SpeedSensorClient connects using noble real Peripheral API and cleans up', async t => {
  const noble = new FakeGattNoble();
  const peripheral = noble.createPeripheral({localName: 'Wahoo Speed'});
  t.equal(typeof peripheral.discoverSomeServicesAndCharacteristicsAsync, 'function', 'real noble exposes the CSC discovery API');
  t.equal(typeof peripheral.discoverServicesAndCharacteristicsAsync, 'undefined', 'the invented method does not exist on real noble');

  const client = new SpeedSensorClient(noble, {
    logger: silentLogger,
    scanCoordinator: {acquire: async () => true, release: async () => false},
    statTimeout: 60000,
  });
  const stats = collectStats(client);
  let connected = 0;
  client.on('connected', () => { connected += 1; });

  const connecting = client.connect();
  await flush();
  noble.emit('discover', peripheral);
  await connecting;

  t.equal(connected, 1, 'emits connected after real GATT discovery and subscribe');
  t.equal(client.isConnected, true, 'marks the link connected');
  t.equal(peripheral.state, 'connected', 'noble peripheral is connected');
  t.equal(client.characteristic.uuid, '2a5b', 'subscribed to the CSC measurement characteristic');
  const characteristic = noble.findCharacteristic(peripheral);
  t.equal(characteristic.subscribeCalls, 1, 'subscribes once');
  t.ok(client.statTimer, 'watchdog is armed on connect before any frame');
  t.equal(client.statTimer.hasRef(), false, 'watchdog timer is unrefed');

  noble.emitCharacteristicData(peripheral, cscFrame({flags: 0x01, wheelRevolutions: 10, wheelEventTime: 1024}));
  noble.emitCharacteristicData(peripheral, cscFrame({flags: 0x01, wheelRevolutions: 12, wheelEventTime: 2048}));
  t.equal(stats.length, 2, 'notifications reach the speed parser');
  t.ok(Math.abs(stats[1].speedMps - 4.2) < 1e-9, 'speed is computed from notifications');

  await client.disconnect();
  t.equal(client.isConnected, false, 'disconnect clears connected state');
  t.equal(characteristic.unsubscribeCalls, 1, 'unsubscribes on disconnect');
  t.equal(noble.disconnectCalls.get(peripheral.id), 1, 'releases the physical link');
  t.equal(characteristic.listenerCount('data'), 0, 'removes its notification listener');
  t.equal(peripheral.listenerCount('disconnect'), 0, 'removes its disconnect listener');
  t.equal(client.statTimer, null, 'clears the watchdog timer');
  t.end();
});

test('SpeedSensorClient bounds silent GATT setup with a deadline and releases the link', async t => {
  const noble = new FakeGattNoble();
  noble.deferSubscribe = true;
  const peripheral = noble.createPeripheral({localName: 'Wahoo Speed'});
  const client = new SpeedSensorClient(noble, {
    logger: silentLogger,
    scanCoordinator: {acquire: async () => true, release: async () => false},
    setupTimeoutMs: 25,
    statTimeout: 0,
    retryDelay: 60000,
  });
  let failures = 0;
  client.on('connect-failed', () => { failures += 1; });
  // The setup deadline timer is unrefed in production; keep the test process
  // alive while waiting for it to fire.
  const keepAlive = setTimeout(() => {}, 1000);
  try {
    const connecting = client.connect();
    await flush();
    noble.emit('discover', peripheral);
    await flushUntil(() => noble.pendingSubscriptions.length === 1);
    t.ok(client.connectTimer, 'setup deadline timer is active while GATT setup is pending');
    t.equal(client.connectTimer.hasRef(), false, 'setup deadline timer is unrefed');

    await connecting;
    t.equal(client.isConnected, false, 'a timed-out peer is never marked connected');
    t.equal(client.connecting, false, 'connecting latch is cleared');
    t.equal(failures, 1, 'emits connect-failed for the timeout');
    t.equal(noble.disconnectCalls.get(peripheral.id), 1, 'releases the physical link after setup timeout');
    t.equal(noble.findCharacteristic(peripheral).unsubscribeCalls, 1, 'unsubscribes the half-open characteristic');
    t.ok(client.retryTimer, 'schedules a later reconnect');
    t.equal(client.retryTimer.hasRef(), false, 'retry timer is unrefed');
    t.equal(client.connectTimer, null, 'deadline timer is cleared');
    await client.disconnect();
  } finally {
    clearTimeout(keepAlive);
  }
  t.end();
});

test('SpeedSensorClient observes a disconnect during GATT discovery and retries later', async t => {
  const noble = new FakeGattNoble();
  noble.deferDiscoverServices = true;
  const peripheral = noble.createPeripheral({localName: 'Wahoo Speed'});
  const client = new SpeedSensorClient(noble, {
    logger: silentLogger,
    scanCoordinator: {acquire: async () => true, release: async () => false},
    setupTimeoutMs: 1000,
    statTimeout: 0,
    retryDelay: 60000,
  });

  const connecting = client.connect();
  await flush();
  noble.emit('discover', peripheral);
  await flushUntil(() => noble.pendingDiscoveries.length === 1);
  t.equal(peripheral.listenerCount('disconnect'), 1, 'disconnect is observed before GATT discovery completes');

  noble.emitPeripheralDisconnect(peripheral);
  await Promise.race([connecting, wait(200).then(() => { throw new Error('connect hung after disconnect'); })]);
  t.equal(client.isConnected, false, 'disconnected setup is not connected');
  t.equal(client.connecting, false, 'connecting latch is cleared');
  t.ok(client.retryTimer, 'reconnect is scheduled after setup-time disconnect');
  await client.disconnect();
  t.end();
});

test('SpeedSensorClient watchdog triggers teardown even when no frame ever arrives', async t => {
  const noble = new FakeGattNoble();
  const peripheral = noble.createPeripheral({localName: 'Wahoo Speed'});
  const client = new SpeedSensorClient(noble, {
    logger: silentLogger,
    scanCoordinator: {acquire: async () => true, release: async () => false},
    statTimeout: 25,
    retryDelay: 60000,
  });
  let disconnects = 0;
  client.on('disconnect-detected', () => { disconnects += 1; });

  const connecting = client.connect();
  await flush();
  noble.emit('discover', peripheral);
  await connecting;
  t.equal(client.isConnected, true, 'connected before watchdog expiry');

  await wait(60);
  t.equal(disconnects, 1, 'watchdog reports the silent link as disconnected');
  t.equal(client.isConnected, false, 'silent sensor is marked disconnected');
  t.equal(noble.disconnectCalls.get(peripheral.id), 1, 'watchdog tears down the physical link');
  t.ok(client.retryTimer, 'watchdog schedules reconnect');
  await client.disconnect();
  t.end();
});

test('SpeedSensorClient timers are unrefed', t => {
  const {client} = createClient({statTimeout: 60000, retryDelay: 60000});
  client.onSpeedData(cscFrame({flags: 0x01, wheelRevolutions: 1, wheelEventTime: 1024}));
  t.ok(client.statTimer, 'watchdog timer exists');
  t.equal(client.statTimer.hasRef(), false, 'stat watchdog is unrefed');
  client.clearStatTimer();
  client.scheduleReconnect();
  t.ok(client.retryTimer, 'retry timer exists');
  t.equal(client.retryTimer.hasRef(), false, 'retry timer is unrefed');
  client.clearRetryTimer();
  t.end();
});