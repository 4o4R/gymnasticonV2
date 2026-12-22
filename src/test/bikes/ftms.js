import {EventEmitter} from 'events';

import test from '../support/tape.js';
import {
  matchesFtmsName,
  createFtmsFilter,
  FtmsBikeClient,
  resetIdleRest,
  isIdleRestPending
} from '../../bikes/ftms.js';
import {parseIndoorBikeData, parseIndoorBikeDataDetailed} from '../../bikes/ftms-indoor-bike.js';
import {createBikeClient} from '../../bikes/index.js';
import {monotonicMs} from '../../util/time.js';

// Captured from an Abilica SP900 (iConsole+0031): flags 0x1FFE (bits 1..12
// set, bit 0 clear), 31 bytes on the wire. Under FTMS 1.0 section 4.9.1 the
// declared fields consume 30 bytes, so the capture carries one vendor trailing byte.
const SP900_FRAME = Buffer.from('fe1f940700006800000075010004003500000002000000000000008f040000', 'hex');

function u8(value) {
  return Buffer.from([value]);
}

function u16(value) {
  const buf = Buffer.alloc(2);
  buf.writeUInt16LE(value, 0);
  return buf;
}

function s16(value) {
  const buf = Buffer.alloc(2);
  buf.writeInt16LE(value, 0);
  return buf;
}

function frame(flags, ...fields) {
  const header = Buffer.alloc(2);
  header.writeUInt16LE(flags, 0);
  return Buffer.concat([header, ...fields]);
}

test('parseIndoorBikeData() decodes an all-fields iConsole+ frame', t => {
  const {speed, cadence, resistance, power} = parseIndoorBikeData(SP900_FRAME);
  t.ok(Math.abs(speed - 19.4 / 3.6) < 1e-9, 'speed 19.40 km/h in m/s');
  t.equal(cadence, 52, 'cadence (rpm)');
  t.equal(resistance, 4, 'resistance level');
  t.equal(power, 53, 'power (watts)');
  t.end();
});

test('parseIndoorBikeData() accounts for every byte of the 31-byte SP900 capture', t => {
  const detailed = parseIndoorBikeDataDetailed(SP900_FRAME);
  t.equal(detailed.fields.power, 53, 'power decoded');
  t.equal(detailed.fields.cadence, 52, 'cadence decoded');
  t.equal(detailed.fields.totalEnergy, 2, 'bit 8 Expended Energy group decoded in spec order');
  t.equal(detailed.bytesConsumed, 30, 'every byte declared by the flags is consumed');
  t.equal(detailed.remainingBytes, 1, 'the SP900 capture has one trailing byte beyond the declared layout');
  t.equal(detailed.bytesConsumed + detailed.remainingBytes, SP900_FRAME.length,
    'all 31 bytes of the capture are accounted for');
  const exact = parseIndoorBikeDataDetailed(SP900_FRAME.subarray(0, 30));
  t.equal(exact.bytesConsumed, 30, 'the declared 30-byte layout consumes all 30 bytes');
  t.equal(exact.remainingBytes, 0, 'no unaccounted bytes in a spec-length frame');
  t.end();
});

test('parseIndoorBikeData() keeps complete fields from a frame truncated to a 20-byte MTU payload', t => {
  const result = parseIndoorBikeData(SP900_FRAME.subarray(0, 20));
  t.equal(result.power, 53, 'power survives truncation');
  t.equal(result.cadence, 52, 'cadence survives truncation');
  t.equal(result.resistance, 4, 'resistance survives truncation');
  t.end();
});

test('FtmsBikeClient reports power, cadence and resistance, and leaves zero speed to the app estimate', t => {
  const client = new FtmsBikeClient(null);
  const emitted = [];
  client.on('stats', s => emitted.push(s));
  client.onReceive(SP900_FRAME);
  client.onReceive(Buffer.from('44000000a0009600', 'hex')); // speed 0, cadence 80, power 150
  t.equal(emitted[0].power, 53, 'power from the SP900 frame');
  t.equal(emitted[0].resistance, 4, 'resistance forwarded in stats');
  t.equal(emitted[1].power, 150, 'power from the second frame');
  t.equal(emitted[1].cadence, 80, 'cadence from the second frame');
  t.equal(emitted[1].resistance, 4, 'resistance held while still fresh');
  t.notOk('speed' in emitted[1], 'zero speed omitted');
  t.end();
});

test('FtmsBikeClient forwards console heart rate and never rebroadcasts elapsed time as HR', t => {
  const client = new FtmsBikeClient(null);
  const emitted = [];
  client.on('stats', s => emitted.push(s));

  // flags 0x0844 = speed present, cadence, power, elapsed time (bit 11). Under
  // the old bit map this elapsed=1234 frame produced heartRate 210.
  client.onReceive(frame(0x0844, u16(1000), u16(160), s16(200), u16(1234)));
  t.equal(emitted[0].power, 200, 'power decoded');
  t.equal(emitted[0].cadence, 80, 'cadence decoded');
  t.notOk('heartRate' in emitted[0], 'elapsed time is not emitted as heart rate');

  // flags 0x0264 = speed present, cadence, resistance (bit 5), power, heart rate (bit 9).
  client.onReceive(frame(0x0264, u16(0), u16(180), s16(7), s16(210), u8(142)));
  t.equal(emitted[1].power, 210, 'power decoded');
  t.equal(emitted[1].cadence, 90, 'cadence decoded');
  t.equal(emitted[1].resistance, 7, 'resistance forwarded');
  t.equal(emitted[1].heartRate, 142, 'real heart rate preserved');

  // A console heart rate of 0 clears the field immediately.
  client.onReceive(frame(0x0244, u16(0), u16(180), s16(210), u8(0)));
  t.notOk('heartRate' in emitted[2], 'zero heart rate clears the forwarded HR');
  t.end();
});

test('matchesFtmsName() recognizes iConsole+ consoles', t => {
  t.ok(matchesFtmsName({advertisement: {localName: 'iConsole+0031'}}), 'matches iConsole+0031');
  t.notOk(matchesFtmsName({advertisement: {localName: 'IC Bike'}}), 'leaves IC4 alone');
  t.notOk(matchesFtmsName({advertisement: {}}), 'rejects nameless advertisements');
  t.end();
});

test('createFtmsFilter() accepts any FTMS advertiser unless pinned to a MAC', t => {
  const generic = {address: 'aa:bb:cc:dd:ee:ff', advertisement: {localName: 'Some Bike', serviceUuids: ['1826']}};
  t.ok(createFtmsFilter()(generic), 'any FTMS advertiser without an address');
  t.notOk(createFtmsFilter()({advertisement: {localName: 'Watch', serviceUuids: ['180d']}}), 'rejects non-FTMS devices');
  t.ok(createFtmsFilter('AA:BB:CC:DD:EE:FF')(generic), 'matches the configured MAC');
  t.notOk(createFtmsFilter('11:22:33:44:55:66')(generic), 'rejects other MACs');
  t.end();
});

test('FtmsBikeClient.disconnect() aborts a scan that never matches', async t => {
  const noble = new EventEmitter();
  noble.startScanningAsync = async () => {};
  noble.stopScanning = () => {};
  const originalLog = console.log;
  console.log = () => {};
  try {
    const client = new FtmsBikeClient(noble, createFtmsFilter('E0:DF:01:C6:26:80'));
    const pending = client.connect();
    await new Promise(resolve => setTimeout(resolve, 5));
    await client.disconnect();
    await pending.then(() => t.fail('connect should reject'), e => t.match(e.message, /aborted/, 'connect rejects'));
    t.equal(client.state, 'disconnected', 'client is disconnected');
  } finally {
    console.log = originalLog;
  }
  t.end();
});

test('FtmsBikeClient cancellation after a scan match still stops the native scan', async t => {
  const noble = new EventEmitter();
  let stops = 0;
  noble.startScanningAsync = async () => {};
  noble.stopScanning = () => { stops += 1; };
  noble.stopScanningAsync = async () => { stops += 1; };
  const peripheral = new EventEmitter();
  peripheral.address = 'e0:df:01:c6:26:80';
  peripheral.advertisement = {localName: 'iConsole+0031'};
  peripheral.state = 'disconnected';
  let rejectConnect;
  peripheral.connectAsync = () => new Promise((_resolve, reject) => {
    rejectConnect = reject;
    peripheral.state = 'connecting';
  });
  peripheral.disconnectAsync = async () => {
    peripheral.state = 'disconnected';
    rejectConnect?.(new Error('disconnected'));
  };
  const originalLog = console.log;
  console.log = () => {};
  try {
    const client = new FtmsBikeClient(noble, p => p.address === peripheral.address);
    const pending = client.connect();
    await new Promise(resolve => setTimeout(resolve, 5));
    noble.emit('discover', peripheral);
    await new Promise(resolve => setTimeout(resolve, 5));
    await client.disconnect();
    await pending.catch(() => {});
    t.ok(stops >= 1, 'scan is stopped even when cancellation races the matched peripheral');
  } finally {
    console.log = originalLog;
    resetIdleRest();
  }
  t.end();
});

test('FtmsBikeClient clears idle-rest state when a pending wake connection is cancelled', async t => {
  resetIdleRest();
  const noble = new EventEmitter();
  noble.startScanningAsync = async () => {};
  noble.stopScanning = () => {};
  const opts = {idleTimeoutMs: 1, consoleSleepMs: 100, consoleQuietMs: 40};
  const originalLog = console.log;
  console.log = () => {};
  try {
    const idle = idleTestClient(noble, opts);
    await new Promise(resolve => setTimeout(resolve, 5));
    idle.onReceive(IDLE_FRAME);
    t.ok(isIdleRestPending(), 'idle rest is pending after release');
    const client = new FtmsBikeClient(noble, p => p.address === 'bike', opts);
    const pending = client.connect();
    await new Promise(resolve => setTimeout(resolve, 5));
    await client.disconnect();
    await pending.catch(() => {});
    t.equal(isIdleRestPending(), false, 'cancelling the wake connection clears the module-level rest lock');
  } finally {
    console.log = originalLog;
    resetIdleRest();
  }
  t.end();
});

test('FtmsBikeClient scans without a service UUID filter', async t => {
  const noble = new EventEmitter();
  let scannedUuids = 'unset';
  noble.startScanningAsync = async (uuids) => { scannedUuids = uuids; };
  noble.stopScanning = () => {};
  const originalLog = console.log;
  console.log = () => {};
  try {
    const client = new FtmsBikeClient(noble);
    const pending = client.connect().catch(() => {});
    await new Promise(resolve => setTimeout(resolve, 5));
    t.equal(scannedUuids, null, 'consoles that omit FTMS from their advertisement stay visible');
    await client.disconnect();
    await pending;
  } finally {
    console.log = originalLog;
  }
  t.end();
});

test('autodetect picks the ftms profile for iConsole+ ahead of ic8', async t => {
  const noble = new EventEmitter();
  noble.startScanningAsync = async () => {};
  noble.stopScanningAsync = async () => {};
  const originalLog = console.log;
  console.log = () => {};
  try {
    const pending = createBikeClient({bike: 'autodetect', defaultBike: 'keiser', bikeConnectTimeout: 1}, noble);
    setTimeout(() => {
      noble.emit('discover', {address: 'e0:df:01:c6:26:80', advertisement: {localName: 'iConsole+0031', serviceUuids: ['1826']}});
    }, 0);
    const client = await pending;
    t.ok(client instanceof FtmsBikeClient, 'selects FtmsBikeClient');
  } finally {
    console.log = originalLog;
  }
  t.end();
});

function idleTestClient(noble, options) {
  const client = new FtmsBikeClient(noble, p => p.address === 'bike', options);
  client.state = 'connected';
  client.lastActive = monotonicMs();
  client.disconnect = async () => { client.state = 'disconnected'; client.released = true; };
  return client;
}

const IDLE_FRAME = Buffer.from('fe1f00000000000000000000000100000000000000000000000000000000', 'hex');
const ACTIVE_FRAME = Buffer.from('fe1f940700006800000075010004003500000002000000000000008f040000', 'hex');

test('FtmsBikeClient releases the bike after the idle timeout, but not while pedalling', async t => {
  resetIdleRest();
  const originalLog = console.log;
  console.log = () => {};
  try {
    const client = idleTestClient(new EventEmitter(), {idleTimeoutMs: 20});
    await new Promise(r => setTimeout(r, 30));
    client.onReceive(ACTIVE_FRAME);
    t.notOk(client.released, 'pedalling resets the idle timer');
    await new Promise(r => setTimeout(r, 30));
    client.onReceive(IDLE_FRAME);
    t.ok(client.released, 'released after idle timeout');
  } finally {
    console.log = originalLog;
    resetIdleRest();
  }
  t.end();
});

test('FtmsBikeClient ignores a wall-clock jump (NTP sync after boot) when checking idle', t => {
  resetIdleRest();
  const realNow = Date.now;
  Date.now = () => realNow() + 59 * 24 * 3600 * 1000;
  try {
    const client = idleTestClient(new EventEmitter(), {idleTimeoutMs: 600000});
    client.onReceive(IDLE_FRAME);
    t.notOk(client.released, 'not released right after connecting');
  } finally {
    Date.now = realNow;
    resetIdleRest();
  }
  t.end();
});

async function restScenario(t, {keepAdvertising}) {
  resetIdleRest();
  const noble = new EventEmitter();
  const scans = {starts: 0, stops: 0};
  noble.startScanningAsync = async () => { scans.starts += 1; };
  noble.stopScanningAsync = async () => { scans.stops += 1; };
  noble.stopScanning = () => { scans.stops += 1; };
  const originalLog = console.log;
  const logs = [];
  console.log = (...a) => logs.push(a.join(' '));
  try {
    const opts = {idleTimeoutMs: 1, consoleSleepMs: 100, consoleQuietMs: 40};
    const idle = idleTestClient(noble, opts);
    await new Promise(r => setTimeout(r, 5));
    idle.onReceive(IDLE_FRAME);
    const next = new FtmsBikeClient(noble, p => p.address === 'bike', opts);
    next.state = 'connecting';
    const advert = setInterval(() => keepAdvertising() && noble.emit('discover', {address: 'bike', advertisement: {}}), 10);
    const started = Date.now();
    await next.waitForConsoleSleep(new EventEmitter());
    clearInterval(advert);
    return {elapsed: Date.now() - started, logs: logs.join('\n'), scans};
  } finally {
    console.log = originalLog;
    resetIdleRest();
  }
}

test('after an idle release, reconnecting waits until the console stops advertising', async t => {
  let advertise = true;
  setTimeout(() => { advertise = false; }, 60);
  const {elapsed, logs, scans} = await restScenario(t, {keepAdvertising: () => advertise});
  t.ok(elapsed >= 60, 'kept waiting while the console was awake');
  t.ok(logs.includes('console is asleep'), 'resumes once the console sleeps');
  t.ok(scans.starts >= 1, 'started the sleep-detection scan');
  t.equal(scans.stops, scans.starts, 'stopped the scan it started when the wait finished');
  t.end();
});

test('after an idle release, a console that stays awake past its sleep timeout means someone is riding', async t => {
  const {elapsed, logs} = await restScenario(t, {keepAdvertising: () => true});
  t.ok(elapsed >= 100, 'waited for the console sleep timeout');
  t.ok(logs.includes('someone is riding'), 'reconnects without waiting for sleep');
  t.end();
});

test('FtmsBikeClient expires omitted fields after fieldStaleMs and keeps recent ones', t => {
  let now = 0;
  const client = new FtmsBikeClient(null, matchesFtmsName, {fieldStaleMs: 100, now: () => now});
  const emitted = [];
  client.on('stats', s => emitted.push(s));
  const speedOnly = Buffer.from('0000da02', 'hex'); // flags 0, instantaneous speed only (10 m/s? 7.30 km/h)

  client.onReceive(Buffer.from('44000000a000c800', 'hex')); // speed 0, cadence 80, power 200
  t.equal(emitted[0].power, 200, 'power captured');
  t.equal(emitted[0].cadence, 80, 'cadence captured');

  now = 50;
  client.onReceive(speedOnly);
  t.equal(emitted[1].power, 200, 'recent omitted power is held briefly');
  t.equal(emitted[1].cadence, 80, 'recent omitted cadence is held briefly');
  t.ok(emitted[1].speed > 0, 'speed from the current frame is forwarded');

  now = 200;
  client.onReceive(speedOnly);
  t.equal(emitted[2].power, 0, 'stale omitted power expires to zero');
  t.equal(emitted[2].cadence, 0, 'stale omitted cadence expires to zero');
  t.end();
});

test('FtmsBikeClient expires omitted heart rate after fieldStaleMs', t => {
  let now = 0;
  const client = new FtmsBikeClient(null, matchesFtmsName, {fieldStaleMs: 100, now: () => now});
  const emitted = [];
  client.on('stats', s => emitted.push(s));

  client.onReceive(frame(0x0244, u16(0), u16(160), s16(200), u8(142)));
  t.equal(emitted[0].heartRate, 142, 'heart rate captured');
  now = 50;
  client.onReceive(frame(0x0044, u16(0), u16(160), s16(200)));
  t.equal(emitted[1].heartRate, 142, 'recent omitted heart rate is held briefly');
  now = 200;
  client.onReceive(frame(0x0044, u16(0), u16(160), s16(200)));
  t.notOk('heartRate' in emitted[2], 'stale omitted heart rate expires');
  t.end();
});

test('FtmsBikeClient.getConnectTimeoutMs extends the budget only while console sleep is pending', async t => {
  resetIdleRest();
  const opts = {idleTimeoutMs: 1, consoleSleepMs: 100, consoleQuietMs: 40};
  const noble = new EventEmitter();
  noble.startScanningAsync = async () => {};
  const idle = idleTestClient(noble, opts);
  const next = new FtmsBikeClient(noble, p => p.address === 'bike', opts);
  try {
    t.equal(next.getConnectTimeoutMs(30000), 30000, 'normal budget when no sleep wait is pending');
    await new Promise(r => setTimeout(r, 5));
    idle.onReceive(IDLE_FRAME);
    t.equal(next.getConnectTimeoutMs(30000), 30000 + 100 + 40 + 5000, 'extended budget includes sleep and quiet windows');
  } finally {
    resetIdleRest();
  }
  t.end();
});

test('FtmsBikeClient.connect() fails when the bike drops during service discovery', async t => {
  resetIdleRest();
  const noble = new EventEmitter();
  noble.startScanningAsync = async () => {};
  noble.stopScanning = () => {};
  const peripheral = new EventEmitter();
  peripheral.address = 'e0:df:01:c6:26:80';
  peripheral.advertisement = {localName: 'iConsole+0031'};
  peripheral.connectAsync = async () => {};
  peripheral.discoverSomeServicesAndCharacteristicsAsync = () => new Promise(() => {}); // noble never settles after a drop
  const originalLog = console.log;
  console.log = () => {};
  try {
    const client = new FtmsBikeClient(noble, createFtmsFilter('E0:DF:01:C6:26:80'));
    let disconnectEvents = 0;
    client.on('disconnect', () => disconnectEvents++);
    const pending = client.connect();
    setTimeout(() => noble.emit('discover', peripheral), 0);
    await new Promise(r => setTimeout(r, 10));
    peripheral.emit('disconnect');
    const outcome = await Promise.race([
      pending.then(() => 'resolved', () => 'rejected'),
      new Promise(r => setTimeout(() => r('hung'), 200)),
    ]);
    t.equal(outcome, 'rejected', 'connect rejects so the app can retry');
    t.equal(disconnectEvents, 1, 'disconnect still reported to the app');
    t.equal(client.state, 'disconnected', 'client is disconnected');
  } finally {
    console.log = originalLog;
  }
  t.end();
});

function createFtmsPeripheral({address = 'aa:bb:cc:dd:ee:ff', subscribeFails = false, characteristics} = {}) {
  const peripheral = new EventEmitter();
  peripheral.address = address;
  peripheral.advertisement = {localName: 'iConsole+0031'};
  peripheral.state = 'disconnected';
  peripheral.connectCalls = 0;
  peripheral.disconnectCalls = 0;
  peripheral.connectAsync = async () => {
    peripheral.connectCalls += 1;
    peripheral.state = 'connected';
  };
  peripheral.disconnectAsync = async () => {
    peripheral.disconnectCalls += 1;
    peripheral.state = 'disconnected';
    peripheral.emit('disconnect');
  };
  const characteristic = new EventEmitter();
  characteristic.uuid = '2ad2';
  characteristic.subscribeAsync = async () => {
    if (subscribeFails) throw new Error('subscribe failed');
  };
  peripheral.indoorBikeData = characteristic;
  peripheral.discoverSomeServicesAndCharacteristicsAsync = async () => ({
    characteristics: characteristics !== undefined ? characteristics : [characteristic],
  });
  return peripheral;
}

function createNoble() {
  const noble = new EventEmitter();
  noble.state = 'poweredOn';
  noble.scanStarts = 0;
  noble.startScanningAsync = async () => { noble.scanStarts += 1; };
  noble.stopScanning = () => {};
  noble.stopScanningAsync = async () => {};
  return noble;
}

test('FtmsBikeClient.connect() releases the GATT link when GATT setup fails', async t => {
  resetIdleRest();
  const originalLog = console.log;
  console.log = () => {};
  try {
    const noble = createNoble();
    const missingChar = createFtmsPeripheral({characteristics: []});
    const client = new FtmsBikeClient(noble, matchesFtmsName, {peripheral: missingChar});
    await client.connect().then(() => t.fail('connect should fail'), error => {
      t.match(error.message, /Indoor Bike Data characteristic not found/, 'clear reason');
    });
    t.equal(missingChar.disconnectCalls, 1, 'link released after characteristic lookup failed');
    t.equal(missingChar.state, 'disconnected', 'peripheral is physically disconnected');
    t.equal(client.peripheral, null, 'client dropped the peripheral');
    t.equal(client.state, 'disconnected', 'client state cleared');

    const failingSubscribe = createFtmsPeripheral({subscribeFails: true});
    const subscribeClient = new FtmsBikeClient(noble, matchesFtmsName, {peripheral: failingSubscribe});
    await subscribeClient.connect().then(() => t.fail('connect should fail'), error => {
      t.match(error.message, /subscribe failed/, 'subscribe failure surfaces');
    });
    t.equal(failingSubscribe.disconnectCalls, 1, 'link released after subscribe failed');
    t.equal(subscribeClient.peripheral, null, 'client dropped the peripheral');
    t.equal(subscribeClient.state, 'disconnected', 'state cleared after subscribe failure');
  } finally {
    console.log = originalLog;
    resetIdleRest();
  }
  t.end();
});

test('FtmsBikeClient.disconnect() releases the physical link even when state says disconnected', async t => {
  const peripheral = createFtmsPeripheral();
  peripheral.state = 'connected';
  const client = new FtmsBikeClient(createNoble());
  client.peripheral = peripheral;
  client.state = 'disconnected'; // leaked link after a failed setup path
  await client.disconnect();
  t.equal(peripheral.disconnectCalls, 1, 'disconnectPeripheral was still called');
  t.equal(peripheral.state, 'disconnected', 'physical peripheral released');
  t.equal(client.peripheral, null, 'client reference cleared');
  t.end();
});

test('after idle release, connect ignores the pre-sleep peripheral and uses the wake scan', async t => {
  resetIdleRest();
  const originalLog = console.log;
  console.log = () => {};
  try {
    const noble = createNoble();
    const idle = idleTestClient(noble, {idleTimeoutMs: 1});
    await new Promise(r => setTimeout(r, 5));
    idle.onReceive(IDLE_FRAME);
    t.ok(isIdleRestPending(), 'idle rest wait is pending');
    const stale = createFtmsPeripheral({address: 'aa:aa:aa:aa:aa:aa'});
    const fresh = createFtmsPeripheral({address: 'bb:bb:bb:bb:bb:bb'});
    const client = new FtmsBikeClient(noble, matchesFtmsName, {
      peripheral: stale,
      consoleSleepMs: 10,
      consoleQuietMs: 15,
    });
    const pending = client.connect();
    setTimeout(() => noble.emit('discover', fresh), 80);
    await pending;
    t.equal(stale.connectCalls, 0, 'stale peripheral captured before sleep was not connected');
    t.equal(fresh.connectCalls, 1, 'fresh wake advertisement was connected');
    t.equal(client.peripheral, fresh, 'client uses the waking console');
    t.equal(client.state, 'connected', 'connected after the console woke');
    t.notOk(isIdleRestPending(), 'idle rest cleared after a successful reconnect');
  } finally {
    console.log = originalLog;
    resetIdleRest();
  }
  t.end();
});

test('autodetect routes back to the FTMS profile while the idle rest wait is pending', async t => {
  resetIdleRest();
  const originalLog = console.log;
  console.log = () => {};
  try {
    const noble = createNoble();
    const idle = idleTestClient(noble, {idleTimeoutMs: 1});
    await new Promise(r => setTimeout(r, 5));
    idle.onReceive(IDLE_FRAME);
    const client = await createBikeClient({bike: 'autodetect', defaultBike: 'keiser', bikeConnectTimeout: 1}, noble);
    t.ok(client instanceof FtmsBikeClient, 'selects the FTMS profile without a fresh scan');
    t.equal(noble.scanStarts, 0, 'autodetect did not scan while the console was sleeping/awake');
  } finally {
    console.log = originalLog;
    resetIdleRest();
  }
  t.end();
});

test('FtmsBikeClient releases a console that goes silent without notifications', async t => {
  resetIdleRest();
  const originalLog = console.log;
  console.log = () => {};
  try {
    const noble = createNoble();
    const peripheral = createFtmsPeripheral();
    const client = new FtmsBikeClient(noble, matchesFtmsName, {
      peripheral,
      idleTimeoutMs: 30,
      consoleQuietMs: 1000,
      consoleSleepMs: 1000,
    });
    await client.connect();
    t.equal(client.state, 'connected', 'connected');
    await new Promise(r => setTimeout(r, 90));
    t.equal(client.state, 'disconnected', 'released after the idle timeout without any notification');
    t.ok(peripheral.disconnectCalls >= 1, 'physical link released');
    t.ok(isIdleRestPending(), 'idle rest recorded so the next connect waits for the console');
  } finally {
    console.log = originalLog;
    resetIdleRest();
  }
  t.end();
});

test('FtmsBikeClient.disconnect() ends a connect that is waiting for the console to sleep', async t => {
  resetIdleRest();
  const noble = new EventEmitter();
  noble.startScanningAsync = async () => {};
  const originalLog = console.log;
  console.log = () => {};
  try {
    const opts = {idleTimeoutMs: 1, consoleSleepMs: 100000, consoleQuietMs: 100000};
    const idle = idleTestClient(noble, opts);
    await new Promise(r => setTimeout(r, 5));
    idle.onReceive(IDLE_FRAME);
    const next = new FtmsBikeClient(noble, p => p.address === 'bike', opts);
    const pending = next.connect();
    await new Promise(r => setTimeout(r, 5));
    await next.disconnect();
    const outcome = await Promise.race([
      pending.then(() => 'resolved', e => e.message),
      new Promise(r => setTimeout(() => r('hung'), 200)),
    ]);
    t.match(outcome, /aborted/, 'connect rejects instead of waiting out the console');
    t.equal(noble.listenerCount('discover'), 0, 'advertisement listener removed');
  } finally {
    console.log = originalLog;
    resetIdleRest();
  }
  t.end();
});
