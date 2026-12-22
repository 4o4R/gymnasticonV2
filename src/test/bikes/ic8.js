import {EventEmitter} from 'events';

import test from '../support/tape.js';
import {Ic8BikeClient} from '../../bikes/ic8.js';
import {createBikeClient} from '../../bikes/index.js';
import {Ewma} from '../../util/power-estimator.js';

/**
 * Create an IC8 client with a stub noble so no BLE stack is touched.
 */
function createClient() {
  return new Ic8BikeClient({noble: {}});
}

// Keeps connect()/disconnect() logging out of the test output.
const silentLog = {info() {}, warn() {}, log() {}};

/**
 * Combined wheel + crank CSC packet (flags 0x03): six wheel bytes come first,
 * then the crank revolution count and crank event time.
 */
function combinedPacket({wheelRevolutions, wheelTime, crankRevolutions, crankTimestamp}) {
  const buf = Buffer.alloc(11);
  buf.writeUInt8(0x03, 0);
  buf.writeUInt32LE(wheelRevolutions, 1);
  buf.writeUInt16LE(wheelTime, 5);
  buf.writeUInt16LE(crankRevolutions, 7);
  buf.writeUInt16LE(crankTimestamp, 9);
  return buf;
}

/**
 * Crank-only CSC packet (flags 0x02).
 */
function crankPacket({crankRevolutions, crankTimestamp}) {
  const buf = Buffer.alloc(5);
  buf.writeUInt8(0x02, 0);
  buf.writeUInt16LE(crankRevolutions, 1);
  buf.writeUInt16LE(crankTimestamp, 3);
  return buf;
}

test('onCscData() skips the wheel fields of a combined CSC packet (60 rpm)', t => {
  const client = createClient();
  const stats = [];
  client.on('stats', (value) => stats.push(value));

  // Wheel data is cumulative and irrelevant to cadence, but it shifts the crank
  // offsets by six bytes. One crank revolution per second is 60 rpm.
  client.onCscData(combinedPacket({wheelRevolutions: 10, wheelTime: 2048, crankRevolutions: 100, crankTimestamp: 1024}));
  client.onCscData(combinedPacket({wheelRevolutions: 12, wheelTime: 4096, crankRevolutions: 101, crankTimestamp: 2048}));

  const latest = stats[stats.length - 1];
  t.equal(latest.cadence, 60, 'decodes 60 rpm from the crank half of the packet');
  t.ok(latest.power > 0, 'emits an estimated power for a pedalling rider');
  t.end();
});

test('onCscData() decodes a crank-only CSC packet', t => {
  const client = createClient();
  const stats = [];
  client.on('stats', (value) => stats.push(value));

  client.onCscData(crankPacket({crankRevolutions: 100, crankTimestamp: 1024}));
  client.onCscData(crankPacket({crankRevolutions: 102, crankTimestamp: 2048}));

  t.equal(stats[stats.length - 1].cadence, 120, 'two revolutions in one second is 120 rpm');
  t.end();
});

test('onCscData() ignores malformed CSC frames instead of throwing', t => {
  const client = createClient();
  const stats = [];
  client.on('stats', (value) => stats.push(value));

  t.doesNotThrow(() => client.onCscData(Buffer.from([0x02, 0x64])), 'crank-only frame shorter than 5 bytes is ignored');
  t.doesNotThrow(() => client.onCscData(Buffer.from([0x03, 0, 0, 0, 0, 0, 0, 0x64])), 'combined frame truncated before the crank time is ignored');
  t.doesNotThrow(() => client.onCscData(Buffer.alloc(0)), 'empty frame is ignored');
  t.equal(stats.length, 0, 'no stats emitted for malformed frames');
  t.equal(client.state.rpm, 0, 'no cadence decoded from garbage');
  t.end();
});

test('onCscData() holds cadence between revolutions and reports zero after elapsed inactivity', t => {
  let now = 0;
  const client = new Ic8BikeClient({noble: {}, now: () => now});
  const stats = [];
  client.on('stats', (value) => stats.push(value));

  client.onCscData(crankPacket({crankRevolutions: 100, crankTimestamp: 1024}));
  client.onCscData(crankPacket({crankRevolutions: 101, crankTimestamp: 2048}));
  const pedalling = stats[stats.length - 1];
  t.equal(pedalling.cadence, 60, 'pedalling cadence is 60 rpm');
  t.ok(pedalling.power > 0, 'power estimate is non-zero while pedalling');

  now = 500;
  client.onCscData(crankPacket({crankRevolutions: 101, crankTimestamp: 2048}));
  t.equal(stats[stats.length - 1].cadence, 60, 'a notification between revolutions is not a stop');
  t.ok(stats[stats.length - 1].power > 0, 'duplicate notifications do not cause power dropouts');
  now = 3000;
  client.onCscData(crankPacket({crankRevolutions: 101, crankTimestamp: 2048}));
  const stationary = stats[stats.length - 1];
  t.equal(stationary.cadence, 0, 'cadence drops to 0 instead of holding the previous value');
  t.equal(stationary.power, 0, 'power does not keep the stale estimate');
  t.end();
});

test('slow CSC pedaling gets two crank periods before being treated as stopped', t => {
  let now = 0;
  const client = new Ic8BikeClient({noble: {}, now: () => now});
  client.onCscData(crankPacket({crankRevolutions: 10, crankTimestamp: 1024}));
  now = 3000;
  const latest = crankPacket({crankRevolutions: 11, crankTimestamp: 4096});
  client.onCscData(latest);
  now = 6500;
  client.onCscData(latest);
  t.equal(client.state.rpm, 20, 'slow cadence survives a duplicate beyond the three-second minimum');
  now = 9000;
  client.onCscData(latest);
  t.equal(client.state.rpm, 0, 'two full crank periods of inactivity establish a stop');
  t.equal(client.state.watts, 0, 'stationary power drops immediately when inactivity is established');
  t.end();
});

test('IC8 crank inactivity clears the baseline so a late stale timestamp cannot report phantom cadence', t => {
  let now = 0;
  const client = new Ic8BikeClient({noble: {}, now: () => now});
  client.onCscData(crankPacket({crankRevolutions: 100, crankTimestamp: 1024}));
  client.onCscData(crankPacket({crankRevolutions: 101, crankTimestamp: 2048}));
  t.equal(client.state.rpm, 60, 'petalling starts at 60 rpm');
  now = 70000;
  client.publish();
  t.equal(client.state.rpm, 0, 'long inactivity zeroes cadence');
  t.equal(client.lastCrank, undefined, 'crank baseline is cleared after inactivity');
  t.equal(client.crankIntervalMs, 0, 'crank interval is cleared after inactivity');
  now = 70100;
  client.onCscData(crankPacket({crankRevolutions: 102, crankTimestamp: 3072}));
  t.equal(client.state.rpm, 0, 'the first post-pause sample is a new baseline, not phantom cadence');
  now = 71100;
  client.onCscData(crankPacket({crankRevolutions: 103, crankTimestamp: 4096}));
  t.equal(client.state.rpm, 60, 'normal cadence resumes from the new baseline');
  t.end();
});

test('IC8 merges split FTMS notifications so power and cadence never blank', t => {
  const client = createClient();
  const stats = [];
  client.on('stats', value => stats.push(value));
  // Split capture shape: bit0=1 fragment (cadence 80, power 200, no speed)
  // then bit0=0 completion (19.40 km/h). The old immediate parser produced
  // power 200,0,200,0 on this stream.
  const fragment = Buffer.from('4500a000c800', 'hex');
  const completion = Buffer.from('00009407', 'hex');
  for (let i = 0; i < 3; i += 1) {
    client.onIndoorBikeData(fragment);
    client.onIndoorBikeData(completion);
  }
  t.equal(stats.length, 3, 'one merged record per split pair');
  t.equal(stats.every(s => s.power === 200), true, 'power never blanks');
  t.equal(stats.every(s => s.cadence === 80), true, 'cadence never blanks');
  t.ok(Math.abs(stats[0].speed - (1940 / 100) * (1000 / 3600)) < 1e-9, 'speed decoded from the completion');
  t.end();
});

test('IC8 keeps native power/cadence when an alternating frame omits the field', t => {
  let now = 0;
  const client = new Ic8BikeClient({noble: {}, now: () => now});
  const stats = [];
  client.on('stats', value => stats.push(value));
  // First notification carries cadence/power with speed 0 (flags 0x0044).
  const complete = indoorBikeFrame({cadenceRpm: 80, powerWatts: 200, withSpeed: false});
  client.onIndoorBikeData(complete);
  t.equal(stats[stats.length - 1].power, 200, 'power decoded');
  // A speed-only complete record arrives before the next powered record.
  client.onIndoorBikeData(Buffer.from('0000100e', 'hex'));
  t.equal(stats[stats.length - 1].power, 200, 'power persists across a frame that omits it');
  t.equal(stats[stats.length - 1].cadence, 80, 'cadence persists across a frame that omits it');
  t.ok(Math.abs(stats[stats.length - 1].speed - 10) < 1e-9, 'speed from the current frame');
  t.end();
});

test('IC8 expires native FTMS power/cadence after 10 seconds without them', t => {
  let now = 0;
  const client = new Ic8BikeClient({noble: {}, now: () => now});
  const stats = [];
  client.on('stats', value => stats.push(value));
  client.onIndoorBikeData(indoorBikeFrame({cadenceRpm: 80, powerWatts: 200}));
  t.equal(stats[stats.length - 1].power, 200, 'native power initially decoded');
  now = 11000;
  client.onIndoorBikeData(Buffer.from('0000100e', 'hex'));
  const latest = stats[stats.length - 1];
  t.equal(latest.power, 0, 'stale native power expires to 0');
  t.equal(latest.cadence, 0, 'stale native cadence expires to 0');
  t.end();
});

test('IC8 derives speed from CSC wheel data when FTMS speed is absent', t => {
  let now = 0;
  const client = new Ic8BikeClient({noble: {}, now: () => now});
  const stats = [];
  client.on('stats', value => stats.push(value));

  client.onCscData(combinedPacket({wheelRevolutions: 10, wheelTime: 1024, crankRevolutions: 100, crankTimestamp: 1024}));
  now = 1000;
  client.onCscData(combinedPacket({wheelRevolutions: 12, wheelTime: 2048, crankRevolutions: 101, crankTimestamp: 2048}));
  const latest = stats[stats.length - 1];
  t.ok(Math.abs(latest.speed - 4.2) < 1e-9, 'two wheel revolutions in one second at 2.1 m circumference');

  // FTMS speed is authoritative when present.
  client.onIndoorBikeData(Buffer.from('0000100e', 'hex'));
  t.ok(Math.abs(stats[stats.length - 1].speed - 10) < 1e-9, 'FTMS speed wins over CSC wheel speed');
  t.end();
});

test('IC8 rejects CSC counter resets instead of broadcasting impossible speed or cadence', t => {
  let now = 0;
  const client = new Ic8BikeClient({noble: {}, now: () => now});
  const stats = [];
  client.on('stats', value => stats.push(value));

  client.onCscData(combinedPacket({wheelRevolutions: 100, wheelTime: 1024, crankRevolutions: 65000, crankTimestamp: 1024}));
  client.onCscData(combinedPacket({wheelRevolutions: 102, wheelTime: 2048, crankRevolutions: 65001, crankTimestamp: 2048}));
  t.ok(Math.abs(stats[stats.length - 1].speed - 4.2) < 1e-9, 'normal CSC speed still works before the reset');

  client.onCscData(combinedPacket({wheelRevolutions: 0, wheelTime: 3072, crankRevolutions: 1, crankTimestamp: 3072}));
  const afterReset = stats[stats.length - 1];
  t.notOk('speed' in afterReset, 'a huge wheel-counter delta does not become a BLE speed spike');
  t.equal(afterReset.cadence, 0, 'a huge crank-counter delta does not become an RPM spike');

  client.onCscData(combinedPacket({wheelRevolutions: 1, wheelTime: 4096, crankRevolutions: 2, crankTimestamp: 4096}));
  const resumed = stats[stats.length - 1];
  t.ok(Math.abs(resumed.speed - 2.1) < 1e-9, 'speed resumes from the reset baseline');
  t.equal(resumed.cadence, 60, 'cadence resumes from the reset baseline');
  t.end();
});

test('IC8 parses two-byte resistance payloads and falls back to one byte', t => {
  const client = createClient();
  client.onResistance(Buffer.from([0x64, 0x00]));
  t.equal(client.state.resistance, 1, 'uint16LE 100 uses full resistance');
  client.onResistance(Buffer.from([50]));
  t.equal(client.state.resistance, 0.5, 'single-byte 50 uses half resistance');
  t.end();
});

test('IC8 keeps other telemetry when optional services fail', async t => {
  const harness = createBleHarness({csc: true, ftms: true, cscSubscribeFails: true});
  const client = new Ic8BikeClient({noble: harness.noble, log: silentLog});
  const stats = [];
  client.on('stats', value => stats.push(value));

  await client.connect();
  harness.ftms.emit('data', indoorBikeFrame({cadenceRpm: 80, powerWatts: 200}));
  t.equal(stats[stats.length - 1].power, 200, 'FTMS still works when CSC subscribe fails');
  await client.disconnect();

  const resistanceHarness = createBleHarness({csc: true, ftms: true, resistance: true, resistanceSubscribeFails: true});
  const resistanceClient = new Ic8BikeClient({noble: resistanceHarness.noble, log: silentLog});
  await resistanceClient.connect();
  resistanceHarness.csc.emit('data', crankPacket({crankRevolutions: 100, crankTimestamp: 1024}));
  resistanceHarness.csc.emit('data', crankPacket({crankRevolutions: 101, crankTimestamp: 2048}));
  t.ok(resistanceClient.state.watts > 0, 'CSC still works when resistance subscribe fails');
  await resistanceClient.disconnect();
  t.end();
});

test('IC8 onPeripheralDisconnect resets runtime state like disconnect()', async t => {
  const harness = createBleHarness({csc: true, ftms: true});
  const client = new Ic8BikeClient({noble: harness.noble, log: silentLog});
  let disconnected = 0;
  client.on('disconnect', () => disconnected++);
  await client.connect();
  harness.ftms.emit('data', indoorBikeFrame({cadenceRpm: 80, powerWatts: 200}));
  client.onPeripheralDisconnect();
  t.equal(disconnected, 1, 'disconnect event emitted once');
  t.equal(client.device, null, 'device reference cleared');
  t.equal(client.state.watts, 0, 'state reset');
  t.equal(client.nativePower, undefined, 'native power reset');
  t.equal(client.characteristics.length, 0, 'listeners detached');
  t.end();
});

test('FTMS resistance changes the IC8 estimate when native power is absent', t => {
  const client = createClient();
  client.onIndoorBikeData(Buffer.from('2400100ea0000000', 'hex'));
  const lowResistancePower = client.state.watts;
  client.onIndoorBikeData(Buffer.from('2400100ea0006400', 'hex'));
  t.equal(client.state.resistance, 1, 'a console level of 100 uses the full estimator resistance');
  t.ok(client.state.watts > lowResistancePower, 'changing resistance changes wattage at the same cadence');
  t.end();
});

test('Ewma.reset() clears the smoothed value and re-seeds on the next sample', t => {
  const filter = new Ewma(0.25);
  t.equal(filter.push(200), 200, 'first sample seeds the filter');
  t.equal(filter.push(0), 150, 'the second sample is smoothed normally');

  filter.reset();
  t.equal(filter.value, 0, 'the accumulated value is dropped');
  t.equal(filter.initialized, false, 'the filter behaves like a fresh instance');
  t.equal(filter.push(80), 80, 'the first sample after reset seeds again instead of smoothing from 150');
  t.end();
});

test('parseIndoorBikeData frames from FTMS override the CSC/estimator values', async t => {
  const harness = createBleHarness({csc: true, ftms: true});
  const client = new Ic8BikeClient({noble: harness.noble, log: silentLog});
  const stats = [];
  client.on('stats', (value) => stats.push(value));
  await client.connect();

  t.ok(harness.ftms.subscribed, 'FTMS Indoor Bike Data was subscribed');
  t.ok(harness.csc.subscribed, 'CSC was still subscribed as a fallback');

  // FTMS reports its own cadence and power: those are authoritative.
  harness.ftms.emit('data', indoorBikeFrame({cadenceRpm: 90, powerWatts: 250, speedHundredthsKmh: 3000}));
  const fromFtms = stats[stats.length - 1];
  t.equal(fromFtms.cadence, 90, 'FTMS cadence is used as-is');
  t.equal(fromFtms.power, 250, 'FTMS power is used instead of the estimator');
  t.ok(Math.abs(fromFtms.speed - 30 * (1000 / 3600)) < 1e-9, 'FTMS speed is forwarded in m/s');

  // CSC keeps arriving in parallel (one crank revolution per second = 60 rpm)
  // but must not pull cadence/power back to the fallback values.
  harness.csc.emit('data', crankPacket({crankRevolutions: 100, crankTimestamp: 1024}));
  harness.csc.emit('data', crankPacket({crankRevolutions: 101, crankTimestamp: 2048}));
  const afterCsc = stats[stats.length - 1];
  t.equal(afterCsc.cadence, 90, 'the CSC-derived 60 rpm does not override native cadence');
  t.equal(afterCsc.power, 250, 'native power is not replaced by the CSC estimate');

  await client.disconnect();
  t.end();
});

test('IC8 keeps working on CSC-only consoles', async t => {
  const harness = createBleHarness({csc: true, ftms: false});
  const client = new Ic8BikeClient({noble: harness.noble, log: silentLog});
  const stats = [];
  const ready = [];
  client.on('stats', (value) => stats.push(value));
  client.on('ready', (value) => ready.push(value));

  await client.connect();
  t.equal(ready.length, 1, 'the client reports ready without FTMS Indoor Bike Data');

  harness.csc.emit('data', crankPacket({crankRevolutions: 100, crankTimestamp: 1024}));
  harness.csc.emit('data', crankPacket({crankRevolutions: 102, crankTimestamp: 2048}));
  const latest = stats[stats.length - 1];
  t.equal(latest.cadence, 120, 'CSC cadence is still decoded');
  t.ok(latest.power > 0, 'CSC cadence still produces a power estimate');
  t.notOk('speed' in latest, 'no speed field is invented when the console does not report it');

  await client.disconnect();
  t.end();
});

test('IC8 estimates power from resistance when FTMS reports cadence but no power', async t => {
  const harness = createBleHarness({csc: true, ftms: true, resistance: true});
  const client = new Ic8BikeClient({noble: harness.noble, log: silentLog});
  const stats = [];
  client.on('stats', (value) => stats.push(value));
  await client.connect();

  harness.resistance.emit('data', Buffer.from([80]));
  harness.ftms.emit('data', indoorBikeFrame({cadenceRpm: 80, withPower: false, withSpeed: false}));
  const latest = stats[stats.length - 1];
  t.equal(latest.cadence, 80, 'FTMS cadence is used as-is');
  t.ok(latest.power > 0, 'power falls back to the resistance estimator');

  await client.disconnect();
  t.end();
});

test('IC8 uses native FTMS power even when no cadence source reports rotation', async t => {
  const harness = createBleHarness({csc: false, ftms: true});
  const client = new Ic8BikeClient({noble: harness.noble, log: silentLog});
  const stats = [];
  client.on('stats', (value) => stats.push(value));
  await client.connect();

  harness.ftms.emit('data', indoorBikeFrame({powerWatts: 180, withCadence: false, withSpeed: false}));
  t.equal(stats[stats.length - 1].power, 180, 'native power is trusted without a cadence source');

  await client.disconnect();
  t.end();
});

test('IC8 drops to 0 W immediately when FTMS reports a stopped rider', async t => {
  const harness = createBleHarness({csc: false, ftms: true});
  const client = new Ic8BikeClient({noble: harness.noble, log: silentLog});
  const stats = [];
  client.on('stats', (value) => stats.push(value));
  await client.connect();

  harness.ftms.emit('data', indoorBikeFrame({cadenceRpm: 85, powerWatts: 220, withSpeed: false}));
  t.equal(stats[stats.length - 1].power, 220, 'pedalling power is reported');

  harness.ftms.emit('data', indoorBikeFrame({cadenceRpm: 0, powerWatts: 0, withSpeed: false}));
  const stopped = stats[stats.length - 1];
  t.equal(stopped.power, 0, 'no stale smoothed wattage is emitted');
  t.equal(stopped.cadence, 0, 'cadence drops to 0');

  await client.disconnect();
  t.end();
});

test('IC8 ignores malformed FTMS Indoor Bike Data frames', async t => {
  const harness = createBleHarness({csc: false, ftms: true});
  const client = new Ic8BikeClient({noble: harness.noble, log: silentLog});
  const stats = [];
  client.on('stats', (value) => stats.push(value));
  await client.connect();

  t.doesNotThrow(() => harness.ftms.emit('data', Buffer.from([0x45, 0x00])), 'truncated frame is swallowed');
  t.doesNotThrow(() => harness.ftms.emit('data', Buffer.alloc(0)), 'empty frame is swallowed');
  t.equal(stats.length, 0, 'no stats emitted for malformed frames');

  await client.disconnect();
  t.end();
});

test('IC8 connect() rejects with the existing error when neither CSC nor FTMS is present', async t => {
  const harness = createBleHarness({csc: false, ftms: false});
  const client = new Ic8BikeClient({noble: harness.noble, log: silentLog});

  try {
    await client.connect();
    t.fail('connect() must fail when there is no measurement source');
  } catch (error) {
    t.match(error.message, /CSC Measurement characteristic not found/, 'keeps the reported error message');
  }
  t.ok(harness.disconnectCalls >= 1, 'physical link released after failed connect');
  t.equal(harness.peripheral.state, 'disconnected', 'peripheral disconnected');
  t.equal(client.device, null, 'client dropped the peripheral');
  t.equal(client.state.watts, 0, 'runtime state cleared');
  t.end();
});

test('IC8 connect() releases the link when every subscription fails or discovery errors', async t => {
  const noSource = createBleHarness({csc: true, ftms: true, cscSubscribeFails: true, ftmsSubscribeFails: true});
  const noSourceClient = new Ic8BikeClient({noble: noSource.noble, log: silentLog});
  await noSourceClient.connect().then(() => t.fail('connect should fail'), error => {
    t.match(error.message, /Unable to subscribe to any IC8 measurement characteristic/, 'subscription failure surfaced');
  });
  t.ok(noSource.disconnectCalls >= 1, 'link released after subscriptions failed');
  t.equal(noSource.peripheral.state, 'disconnected', 'peripheral disconnected');
  t.equal(noSourceClient.device, null, 'device reference cleared');

  const badDiscovery = createBleHarness({discoverFails: true});
  const badDiscoveryClient = new Ic8BikeClient({noble: badDiscovery.noble, log: silentLog});
  await badDiscoveryClient.connect().then(() => t.fail('connect should fail'), error => {
    t.match(error.message, /GATT discovery failed/, 'discovery error surfaced');
  });
  t.ok(badDiscovery.disconnectCalls >= 1, 'link released after GATT discovery error');
  t.equal(badDiscovery.peripheral.state, 'disconnected', 'peripheral disconnected');
  t.equal(badDiscoveryClient.device, null, 'device reference cleared');
  t.end();
});

test('IC8 disconnect() cancels a connect stuck in GATT discovery and releases the link', async t => {
  const harness = createBleHarness({discoverHangs: true});
  const client = new Ic8BikeClient({noble: harness.noble, log: silentLog});
  const pending = client.connect();
  await new Promise(r => setTimeout(r, 10));
  await client.disconnect();
  const outcome = await Promise.race([
    pending.then(() => 'resolved', error => error.message),
    new Promise(r => setTimeout(() => r('hung'), 200)),
  ]);
  t.match(outcome, /cancelled/, 'connect rejects when cancelled');
  t.ok(harness.disconnectCalls >= 1, 'physical link released');
  t.equal(harness.peripheral.state, 'disconnected', 'peripheral disconnected');
  t.equal(client.device, null, 'device reference cleared');
  t.end();
});

test('IC8 falls back to CSC when the console refuses FTMS notifications', async t => {
  const harness = createBleHarness({csc: true, ftms: true, ftmsSubscribeFails: true});
  const client = new Ic8BikeClient({noble: harness.noble, log: silentLog});
  const stats = [];
  client.on('stats', (value) => stats.push(value));

  await client.connect();
  harness.csc.emit('data', crankPacket({crankRevolutions: 100, crankTimestamp: 1024}));
  harness.csc.emit('data', crankPacket({crankRevolutions: 101, crankTimestamp: 2048}));
  t.equal(stats[stats.length - 1].cadence, 60, 'CSC still drives cadence after a failed FTMS subscribe');

  await client.disconnect();
  t.end();
});

/**
 * Indoor Bike Data frame (0x2AD2) with the fields the tests need.
 * A complete record includes speed. Zero speed models consoles that do not
 * provide a usable speed reading without incorrectly setting More Data.
 */
function indoorBikeFrame({cadenceRpm = 0, powerWatts = 0, speedHundredthsKmh = 0, withSpeed = true, withCadence = true, withPower = true}) {
  let flags = 0;
  if (withCadence) flags |= 0x0004;
  if (withPower) flags |= 0x0040;

  const parts = [Buffer.alloc(2)];
  parts[0].writeUInt16LE(flags, 0);
  const speed = Buffer.alloc(2);
  speed.writeUInt16LE(withSpeed ? speedHundredthsKmh : 0, 0);
  parts.push(speed);
  if (withCadence) {
    const cadence = Buffer.alloc(2);
    cadence.writeUInt16LE(Math.round(cadenceRpm * 2), 0);
    parts.push(cadence);
  }
  if (withPower) {
    const power = Buffer.alloc(2);
    power.writeInt16LE(powerWatts, 0);
    parts.push(power);
  }
  return Buffer.concat(parts);
}

/**
 * Build a GATT characteristic stand-in with the noble surface ic8.js uses.
 */
function createCharacteristic(uuid, {subscribeFails = false} = {}) {
  const characteristic = new EventEmitter();
  characteristic.uuid = uuid;
  characteristic.subscribed = false;
  characteristic.subscribeAsync = async () => {
    if (subscribeFails) {
      throw new Error(`subscribe failed for ${uuid}`);
    }
    characteristic.subscribed = true;
  };
  return characteristic;
}

/**
 * Minimal noble + peripheral stand-in so Ic8BikeClient.connect() can run
 * without touching a real BLE stack.
 */
function createBleHarness({
  csc = true,
  ftms = true,
  resistance = false,
  ftmsSubscribeFails = false,
  cscSubscribeFails = false,
  resistanceSubscribeFails = false,
  discoverFails = false,
  discoverHangs = false,
} = {}) {
  const noble = new EventEmitter();
  noble.state = 'poweredOn';
  const harness = {noble, scannedUuids: undefined, discoveredServices: undefined, disconnectCalls: 0};
  noble.startScanningAsync = async (uuids) => { harness.scannedUuids = uuids; };
  noble.stopScanningAsync = async () => {};
  noble.stopScanning = () => {};

  const characteristics = [];
  const handles = {};
  if (csc) {
    handles.csc = createCharacteristic('2a5b', {subscribeFails: cscSubscribeFails});
    characteristics.push(handles.csc);
  }
  if (ftms) {
    handles.ftms = createCharacteristic('2ad2', {subscribeFails: ftmsSubscribeFails});
    characteristics.push(handles.ftms);
  }
  if (resistance) {
    handles.resistance = createCharacteristic('fff2', {subscribeFails: resistanceSubscribeFails});
    characteristics.push(handles.resistance);
  }

  const peripheral = new EventEmitter();
  peripheral.address = 'aa:bb:cc:dd:ee:ff';
  peripheral.state = 'disconnected';
  peripheral.advertisement = {localName: 'IC8', serviceUuids: []};
  peripheral.connectAsync = async () => { peripheral.state = 'connected'; };
  peripheral.disconnectAsync = async () => {
    harness.disconnectCalls += 1;
    peripheral.state = 'disconnected';
    peripheral.emit('disconnect');
  };
  peripheral.discoverSomeServicesAndCharacteristicsAsync = (services) => {
    harness.discoveredServices = services;
    if (discoverHangs) return new Promise(() => {});
    if (discoverFails) return Promise.reject(new Error('GATT discovery failed'));
    return Promise.resolve({characteristics});
  };

  setTimeout(() => noble.emit('discover', peripheral), 0);
  return Object.assign(harness, {peripheral, characteristics}, handles);
}

test('IC8 fixed-mode scan accepts name-only adverts and discovers vendor fff2 under fff0', async t => {
  const harness = createBleHarness({resistance: true});
  const client = new Ic8BikeClient({
    noble: harness.noble,
    log: silentLog,
    config: {wheelCircumferenceM: 2.4},
  });
  await client.connect();
  t.equal(harness.scannedUuids, null, 'fixed mode does not filter out name-only IC8/C6 advertisers');
  t.equal(harness.peripheral.advertisement.localName, 'IC8', 'name-only advert matched the scan filter');
  t.ok(harness.discoveredServices.includes('fff0'), 'vendor fff0 service is included in GATT discovery');
  t.equal(harness.resistance.subscribed, true, 'fff2 resistance characteristic is found and subscribed');
  t.equal(client.address, 'aa:bb:cc:dd:ee:ff', 'address getter reports the connected peripheral');
  await client.disconnect();
  t.end();
});

test('IC8 factory forwards speedFallback.circumferenceM into wheel speed estimation', t => {
  const client = createBikeClient({bike: 'ic8', speedFallback: {circumferenceM: 2.4}}, {state: 'poweredOn'});
  t.equal(client.config.wheelCircumferenceM, 2.4, 'configured wheel circumference reaches the IC8 client');
  t.end();
});

test('IC8 cancellation during a delayed subscribe detaches characters before adding listeners', async t => {
  const harness = createBleHarness({csc: true, ftms: true});
  let releaseSubscribe;
  harness.csc.subscribeAsync = () => new Promise(resolve => { releaseSubscribe = resolve; });
  const client = new Ic8BikeClient({noble: harness.noble, log: silentLog});
  const pending = client.connect();
  await new Promise(resolve => setTimeout(resolve, 5));
  const disconnecting = client.disconnect();
  releaseSubscribe();
  const result = await pending.then(() => 'resolved', error => error.message);
  await disconnecting;
  t.match(result, /cancelled/, 'late subscribe completion cannot revive the connection');
  t.equal(harness.csc.listenerCount('data'), 0, 'no data listener is attached after cancellation');
  t.equal(client.device, null, 'device reference is cleared');
  t.end();
});

test('IC8 address pinning scans without service filters and rejects other addresses', async t => {
  const harness = createBleHarness();
  const client = new Ic8BikeClient({
    noble: harness.noble,
    address: 'AA:BB:CC:DD:EE:FF',
    log: silentLog,
  });
  await client.connect();
  t.equal(harness.scannedUuids, null, 'pinned address does not require advertised service UUIDs');
  await client.disconnect();

  const other = new Ic8BikeClient({noble: harness.noble, address: '11:22:33:44:55:66', log: silentLog});
  t.equal(other.matchesPeripheral(harness.peripheral), false, 'a different address is rejected');
  t.end();
});

