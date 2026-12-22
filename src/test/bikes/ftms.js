import {EventEmitter} from 'events';

import test from '../support/tape.js';
import {matchesFtmsName, createFtmsFilter, FtmsBikeClient, resetIdleRest} from '../../bikes/ftms.js';
import {parseIndoorBikeData} from '../../bikes/ftms-indoor-bike.js';
import {createBikeClient} from '../../bikes/index.js';
import {monotonicMs} from '../../util/time.js';

// Captured from an Abilica SP900 (iConsole+0031): flags 0x1FFE, all optional fields present.
const SP900_FRAME = Buffer.from('fe1f940700006800000075010004003500000002000000000000008f040000', 'hex');

test('parseIndoorBikeData() decodes an all-fields iConsole+ frame', t => {
  const {speed, cadence, resistance, power} = parseIndoorBikeData(SP900_FRAME);
  t.ok(Math.abs(speed - 19.4 / 3.6) < 1e-9, 'speed 19.40 km/h in m/s');
  t.equal(cadence, 52, 'cadence (rpm)');
  t.equal(resistance, 4, 'resistance level');
  t.equal(power, 53, 'power (watts)');
  t.end();
});

test('parseIndoorBikeData() keeps complete fields from a frame truncated to a 20-byte MTU payload', t => {
  const result = parseIndoorBikeData(SP900_FRAME.subarray(0, 20));
  t.equal(result.power, 53, 'power survives truncation');
  t.equal(result.cadence, 52, 'cadence survives truncation');
  t.end();
});

test('FtmsBikeClient reports power and cadence, and leaves zero speed to the app estimate', t => {
  const client = new FtmsBikeClient(null);
  const emitted = [];
  client.on('stats', s => emitted.push(s));
  client.onReceive(SP900_FRAME);
  client.onReceive(Buffer.from('44000000a0009600', 'hex')); // speed 0, cadence 80, power 150
  t.equal(emitted[0].power, 53, 'power from the SP900 frame');
  t.deepEqual(emitted[1], {power: 150, cadence: 80}, 'zero speed omitted');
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
  const speedOnly = Buffer.from('0000da02', 'hex'); // flags 0, instantaneous speed only

  client.onReceive(Buffer.from('4500a000c800', 'hex')); // no speed, cadence 80, power 200
  t.equal(emitted[0].power, 200, 'power captured');
  t.equal(emitted[0].cadence, 80, 'cadence captured');

  now = 50;
  client.onReceive(speedOnly);
  t.equal(emitted[1].power, 200, 'recent omitted power is held briefly');
  t.equal(emitted[1].cadence, 80, 'recent omitted cadence is held briefly');

  now = 200;
  client.onReceive(speedOnly);
  t.equal(emitted[2].power, 0, 'stale omitted power expires to zero');
  t.equal(emitted[2].cadence, 0, 'stale omitted cadence expires to zero');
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
