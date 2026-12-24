import {EventEmitter} from 'events';

import test from '../support/tape.js';
import {createBikeClient} from '../../bikes/index.js';
import {FtmsBikeClient, resetIdleRest, isIdleRestPending} from '../../bikes/ftms.js';
import {Ic8BikeClient} from '../../bikes/ic8.js';
import {KeiserBikeClient} from '../../bikes/keiser.js';
import {
  UnnamedBikeFinder,
  isResting,
  isRidden,
  markRidden,
  mayBeIndoorBike,
  resetFtmsDiscovery,
  restMachine,
} from '../../bikes/ftms-discovery.js';

// Laid out by hand from Grupetto's FitnessMachineData.encode(): flags 0x0064 (cadence,
// resistance, power), speed 32.18 km/h, cadence 85 rpm, resistance 45, power 210 W.
const GRUPETTO_FRAME = Buffer.from('6400920caa002d00d200', 'hex');
const GRUPETTO_IDLE_FRAME = Buffer.from('6400000000002d000000', 'hex');

function device(address, {name, uuids = ['1826'], rssi = -60, machineType} = {}) {
  const advertisement = {serviceUuids: uuids, serviceData: []};
  if (name) advertisement.localName = name;
  if (machineType !== undefined) {
    advertisement.serviceData.push({uuid: '1826', data: Buffer.from([1, machineType & 0xff, machineType >> 8])});
  }
  const peripheral = new EventEmitter();
  const indoorBikeData = new EventEmitter();
  indoorBikeData.subscribeAsync = async () => {};
  return Object.assign(peripheral, {
    address,
    advertisement,
    rssi,
    connectable: true,
    state: 'disconnected',
    indoorBikeData,
    characteristics: [indoorBikeData],
    connectAsync: async () => { peripheral.state = 'connected'; },
    disconnectAsync: async () => {
      peripheral.state = 'disconnected';
      peripheral.emit('disconnect');
    },
    discoverSomeServicesAndCharacteristicsAsync: async () => ({characteristics: peripheral.characteristics}),
  });
}

async function quietly(fn) {
  const {log, warn} = console;
  console.log = () => {};
  console.warn = () => {};
  resetFtmsDiscovery();
  resetIdleRest();
  try {
    return await fn();
  } finally {
    console.log = log;
    console.warn = warn;
    resetFtmsDiscovery();
    resetIdleRest();
  }
}

// The scan window is shorter than the head start, so this exercises the end-of-scan choice.
function autodetect(devices, options = {}) {
  const noble = new EventEmitter();
  noble.state = 'poweredOn';
  noble.startScanningAsync = async () => {
    setImmediate(() => devices.forEach(peripheral => noble.emit('discover', peripheral)));
  };
  noble.stopScanning = () => {};
  return createBikeClient({bike: 'autodetect', defaultBike: 'keiser', bikeConnectTimeout: 0.05, ...options}, noble);
}

test('autodetect uses an unknown FTMS bike without any setting', async t => {
  const bike = device('aa:00:00:00:00:01', {name: 'Some New Bike'});
  const client = await quietly(() => autodetect([bike]));
  t.ok(client instanceof FtmsBikeClient, 'uses the FTMS profile');
  t.equal(client.preDiscoveredPeripheral, bike, 'hands over the bike it found');
  t.ok(client.unriddenReleaseMs > 0, 'will let go if nobody pedals');
  t.end();
});

test('autodetect prefers a bike it knows by name over an FTMS machine seen first', async t => {
  const trainer = device('aa:00:00:00:00:02', {name: 'KICKR CORE', rssi: -30});
  const ic8 = device('aa:00:00:00:00:03', {name: 'IC8', rssi: -80});
  const client = await quietly(() => autodetect([trainer, ic8]));
  t.ok(client instanceof Ic8BikeClient, 'the named bike wins even with a weaker signal');
  t.end();
});

test('autodetect picks the closest FTMS bike and skips other machines', async t => {
  const treadmill = device('aa:00:00:00:00:04', {name: 'Runner', rssi: -20, machineType: 0x0001});
  const far = device('aa:00:00:00:00:05', {name: 'Far Bike', rssi: -85, machineType: 0x0020});
  const near = device('aa:00:00:00:00:06', {name: 'Near Bike', rssi: -45, machineType: 0x0020});
  const client = await quietly(() => autodetect([treadmill, far, near]));
  t.equal(client.preDiscoveredPeripheral, near, 'strongest signal among the bikes');
  t.end();
});

test('autodetect does not guess when the rider pinned a bike', async t => {
  const other = device('aa:00:00:00:00:07', {name: 'Other Bike'});
  const pinned = await quietly(() => autodetect([other], {keiserEquipmentId: 0}));
  t.ok(pinned instanceof KeiserBikeClient, 'equipment ID 0 still counts as pinned');
  const wrongAddress = await quietly(() => autodetect([other], {ftmsAddress: 'aa:00:00:00:00:99'}));
  t.ok(wrongAddress instanceof KeiserBikeClient, 'ftmsAddress limits the choice');
  t.end();
});

test('autodetect recognizes Grupetto on a Peloton tablet right away', async t => {
  const tablet = device('aa:00:00:00:00:08', {name: 'Grupetto', uuids: ['1826', '1818', '1816']});
  const client = await quietly(() => autodetect([tablet], {bikeConnectTimeout: 30}));
  t.ok(client instanceof FtmsBikeClient, 'uses the FTMS profile without waiting for the scan window');
  t.equal(client.unriddenReleaseMs, 0, 'a recognized bike is not on trial');
  t.end();
});

test('Grupetto telemetry decodes and the tablet is never put to rest', async t => {
  await quietly(async () => {
    const tablet = device('aa:00:00:00:00:09', {name: 'Grupetto'});
    const client = new FtmsBikeClient(new EventEmitter(), () => true, {peripheral: tablet, idleTimeoutMs: 20});
    const stats = [];
    client.on('stats', s => stats.push(s));
    await client.connect();
    tablet.indoorBikeData.emit('data', GRUPETTO_FRAME);
    t.equal(stats[0].power, 210, 'power');
    t.equal(stats[0].cadence, 85, 'cadence');
    t.ok(Math.abs(stats[0].speed - 32.18 / 3.6) < 0.001, 'speed in m/s');
    tablet.indoorBikeData.emit('data', GRUPETTO_IDLE_FRAME);
    await new Promise(r => setTimeout(r, 60));
    t.equal(client.state, 'connected', 'stays connected through a long break');
    t.notOk(isIdleRestPending(), 'no console-sleep wait before the next ride');
    await client.disconnect();
  });
  t.end();
});

test('a CSC+FTMS bike whose name arrives late is not mistaken for an IC8', async t => {
  await quietly(async () => {
    const uuids = ['1826', '1816'];
    const nameless = device('aa:00:00:00:00:0a', {uuids});
    const named = device('aa:00:00:00:00:0a', {uuids, name: 'Grupetto'});
    t.ok(await autodetect([nameless, named]) instanceof FtmsBikeClient, 'waits for the name');
    t.ok(await autodetect([nameless]) instanceof Ic8BikeClient, 'a console that never sends a name is still an IC8/C6');
  });
  t.end();
});

test('UnnamedBikeFinder waits out the head start and forgets machines that went quiet', t => {
  let now = 1000;
  resetFtmsDiscovery();
  const finder = new UnnamedBikeFinder(() => 'ftms', {headStartMs: 5000, now: () => now});
  t.equal(finder.pick(), null, 'nothing seen yet');
  finder.observe(device('aa:00:00:00:00:0b'));
  now += 4999;
  t.notOk(finder.ready(), 'named bikes still have time');
  now += 1;
  t.ok(finder.ready(), 'ready after the head start');
  now += 10000;
  t.notOk(finder.ready(), 'stale machines are not offered');
  t.end();
});

test('a guessed bike is released when nobody pedals, and kept once someone does', async t => {
  await quietly(async () => {
    const spare = device('aa:00:00:00:00:0c', {name: 'Spare Trainer'});
    const idle = new FtmsBikeClient(new EventEmitter(), () => true, {peripheral: spare, unriddenReleaseMs: 30});
    let disconnects = 0;
    idle.on('disconnect', () => { disconnects += 1; });
    await idle.connect();
    await new Promise(r => setTimeout(r, 90));
    t.equal(idle.state, 'disconnected', 'released');
    t.equal(disconnects, 1, 'the app is told so it can look again');
    t.ok(isResting(spare), 'not picked again right away');
    t.notOk(isIdleRestPending(), 'autodetect is free to find another bike');
    t.ok(await autodetect([spare]) instanceof KeiserBikeClient, 'autodetect skips the resting machine');

    const bike = device('aa:00:00:00:00:0d', {name: 'My Bike'});
    const ridden = new FtmsBikeClient(new EventEmitter(), () => true, {peripheral: bike, unriddenReleaseMs: 30});
    await ridden.connect();
    bike.indoorBikeData.emit('data', GRUPETTO_FRAME);
    bike.indoorBikeData.emit('data', GRUPETTO_IDLE_FRAME);
    await new Promise(r => setTimeout(r, 90));
    t.equal(ridden.state, 'connected', 'a ridden bike is kept');
    t.ok(isRidden(bike), 'and remembered');
    await ridden.disconnect();
  });
  t.end();
});

test('a bike ridden earlier is found again immediately', async t => {
  await quietly(async () => {
    const bike = device('aa:00:00:00:00:0e', {name: 'My Bike'});
    markRidden(bike);
    const client = await autodetect([bike], {bikeConnectTimeout: 30});
    t.equal(client.preDiscoveredPeripheral, bike, 'no head start, no scan timeout');
    t.equal(client.unriddenReleaseMs, 0, 'no longer on trial');
  });
  t.end();
});

test('a guessed machine without bike data rests, but a known console is retried', async t => {
  await quietly(async () => {
    const treadmill = device('aa:00:00:00:00:0f', {name: 'Mystery'});
    treadmill.characteristics = [];
    const guess = new FtmsBikeClient(new EventEmitter(), () => true, {peripheral: treadmill, unriddenReleaseMs: 1000});
    await guess.connect().then(() => t.fail('should reject'), () => t.pass('connect rejects'));
    t.ok(isResting(treadmill), 'left alone for a while');

    const known = device('aa:00:00:00:00:10', {name: 'iConsole+0031'});
    known.characteristics = [];
    const client = new FtmsBikeClient(new EventEmitter(), () => true, {peripheral: known});
    await client.connect().then(() => t.fail('should reject'), () => t.pass('connect rejects'));
    t.notOk(isResting(known), 'a radio glitch does not lock out a known bike');
  });
  t.end();
});

test('mayBeIndoorBike() and restMachine() edge cases', t => {
  resetFtmsDiscovery();
  t.ok(mayBeIndoorBike(device('aa:00:00:00:00:11')), 'no machine type given');
  t.ok(mayBeIndoorBike(device('aa:00:00:00:00:11', {machineType: 0x0020})), 'indoor bike');
  t.notOk(mayBeIndoorBike(device('aa:00:00:00:00:11', {machineType: 0x0010})), 'rower');
  const machine = device('aa:00:00:00:00:12');
  restMachine(machine, 1000, 0);
  restMachine(machine, 10, 0);
  t.ok(isResting(machine, 500), 'a shorter rest never cuts a longer one');
  t.notOk(isResting(machine, 1000), 'rest ends');
  resetFtmsDiscovery();
  t.end();
});
