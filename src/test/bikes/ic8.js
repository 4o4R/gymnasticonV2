import {EventEmitter} from 'events';

import test from '../support/tape.js';
import {Ic8BikeClient} from '../../bikes/ic8.js';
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

test('IC8 publishes each self-contained FTMS notification immediately', t => {
  const client = createClient();
  const stats = [];
  client.on('stats', value => stats.push(value));
  client.onIndoorBikeData(Buffer.from('4500a000c800', 'hex'));
  t.equal(stats.length, 1, 'speed-absent notification emits immediately');
  t.equal(stats[0].power, 200, 'power decoded');
  t.equal(stats[0].cadence, 80, 'cadence decoded');
  t.equal(stats[0].speed, undefined, 'absent speed is not invented');

  client.onIndoorBikeData(Buffer.from('0000100e', 'hex'));
  t.equal(stats.length, 2, 'speed-only notification emits its own record');
  t.ok(Math.abs(stats[1].speed - 10) < 1e-9, 'speed decoded');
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
} = {}) {
  const noble = new EventEmitter();
  noble.state = 'poweredOn';
  const harness = {noble, scannedUuids: undefined};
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
  peripheral.advertisement = {localName: 'IC8', serviceUuids: []};
  peripheral.connectAsync = async () => {};
  peripheral.disconnectAsync = async () => peripheral.emit('disconnect');
  peripheral.discoverSomeServicesAndCharacteristicsAsync = async () => ({characteristics});

  setTimeout(() => noble.emit('discover', peripheral), 0);
  return Object.assign(harness, {peripheral, characteristics}, handles);
}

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

