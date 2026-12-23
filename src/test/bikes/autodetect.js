import {EventEmitter} from 'events';

import test from '../support/tape.js';
import {createBikeClient} from '../../bikes/index.js';
import {KeiserBikeClient} from '../../bikes/keiser.js';
import {Ic8BikeClient} from '../../bikes/ic8.js';

test('Ic8BikeClient.matchesAdvertisement() recognizes C6/IC8 bikes by name', (t) => {
  t.ok(Ic8BikeClient.matchesAdvertisement({advertisement: {localName: 'Bowflex C6'}}), 'matches by Bowflex C6 name');
  t.ok(Ic8BikeClient.matchesAdvertisement({advertisement: {localName: 'IC8'}}), 'matches by IC8 name');
  t.ok(Ic8BikeClient.matchesAdvertisement({advertisement: {localName: 'Schwinn IC8'}}), 'matches Schwinn IC8');
  t.ok(Ic8BikeClient.matchesAdvertisement({advertisement: {localName: 'IC8 123456'}}), 'matches IC8 with a serial token');
  t.ok(Ic8BikeClient.matchesAdvertisement({advertisement: {localName: 'Bowflex C6 Bike'}}), 'matches C6 Bike');
  t.end();
});

test('Ic8BikeClient.matchesAdvertisement() rejects substring lookalikes', (t) => {
  t.notOk(Ic8BikeClient.matchesAdvertisement({advertisement: {localName: 'Polar H10 8C6E1234'}}), 'Polar H10 8C6E is not a C6');
  t.notOk(Ic8BikeClient.matchesAdvertisement({advertisement: {localName: 'KICKR CORE C61A'}}), 'KICKR CORE C61A is not a C6');
  t.notOk(Ic8BikeClient.matchesAdvertisement({advertisement: {localName: 'Schwinn 170'}}), 'Schwinn 170 is not an IC8/C6');
  t.notOk(Ic8BikeClient.matchesAdvertisement({advertisement: {localName: 'Bowflex Treadmill'}}), 'bare Bowflex brand is ambiguous');
  t.end();
});

test('Ic8BikeClient.matchesAdvertisement() needs both CSC and FTMS UUIDs when the name is missing', (t) => {
  t.notOk(Ic8BikeClient.matchesAdvertisement({advertisement: {serviceUuids: ['1826']}}), 'FTMS alone is not an IC8');
  t.notOk(Ic8BikeClient.matchesAdvertisement({advertisement: {serviceUuids: ['1816']}}), 'standalone CSC is not an IC8');
  t.ok(Ic8BikeClient.matchesAdvertisement({advertisement: {serviceUuids: ['1816', '1826']}}), 'CSC + FTMS together identifies a nameless C6/IC8');
  t.ok(Ic8BikeClient.matchesAdvertisement({advertisement: {serviceUuids: ['00001816-0000-1000-8000-00805f9b34fb', '00001826-0000-1000-8000-00805f9b34fb']}}), 'matches full 128-bit service UUID form');
  t.notOk(Ic8BikeClient.matchesAdvertisement({advertisement: {serviceUuids: ['fe9f']}}), 'rejects unrelated service UUIDs');
  t.notOk(Ic8BikeClient.matchesAdvertisement({advertisement: {}}), 'rejects an empty advertisement');
  t.end();
});

test('autodetect reports what the radio saw and falls back with actionable feedback', async (t) => {
  const noble = new EventEmitter();
  noble.startScanningAsync = async () => {};
  noble.stopScanningAsync = async () => {};

  const logs = [];
  const originalLog = console.log;
  const originalWarn = console.warn;
  console.log = (...args) => { logs.push(args.join(' ')); };
  console.warn = (...args) => { logs.push(args.join(' ')); };

  try {
    // Short scan window: keep the test fast but leave room for the discovery
    // events emitted on the next tick on a loaded CI runner.
    const pending = createBikeClient(
      {bike: 'autodetect', defaultBike: 'keiser', bikeConnectTimeout: 0.05, pelotonPath: undefined},
      noble
    );
    setTimeout(() => {
      noble.emit('discover', {address: 'aa:bb:cc:dd:ee:01', advertisement: {localName: 'RandomThing'}});
      noble.emit('discover', {address: 'aa:bb:cc:dd:ee:02', advertisement: {serviceUuids: ['fe9f']}});
    }, 0);

    const client = await pending;

    t.ok(client instanceof KeiserBikeClient, 'falls back to the configured default bike (keiser)');
    const text = logs.join('\n');
    t.ok(text.includes('No supported bike found'), 'logs that no supported bike was found');
    t.ok(text.includes('2 BLE device(s) seen'), 'reports how many devices the radio actually saw');
    t.ok(text.includes('RandomThing'), 'reports a sample of the device names that were seen');
    t.ok(text.includes('default bike: keiser'), 'announces the fallback destination');
  } finally {
    console.log = originalLog;
    console.warn = originalWarn;
  }
  t.end();
});

test('autodetect ignores Keiser review packets and still falls back to the default bike', async (t) => {
  const noble = new EventEmitter();
  noble.startScanningAsync = async () => {};
  noble.stopScanningAsync = async () => {};

  const logs = [];
  const originalLog = console.log;
  const originalWarn = console.warn;
  console.log = (...args) => { logs.push(args.join(' ')); };
  console.warn = (...args) => { logs.push(args.join(' ')); };
  const reviewFrame = Buffer.from('0201063000383803460573000D00042701000A', 'hex');
  reviewFrame.writeUInt8(255, 4); // Main Review data type.

  try {
    const pending = createBikeClient(
      {bike: 'autodetect', defaultBike: 'keiser', bikeConnectTimeout: 0.003, pelotonPath: undefined},
      noble
    );
    setTimeout(() => {
      noble.emit('discover', {
        address: 'aa:bb:cc:dd:ee:03',
        advertisement: {localName: 'M3i', manufacturerData: reviewFrame},
      });
    }, 0);
    const client = await pending;
    t.ok(client instanceof KeiserBikeClient, 'falls back to the default Keiser client');
    const text = logs.join('\n');
    t.ok(text.includes('No supported bike found'), 'review-mode advertisement is not selected as a supported bike');
    t.ok(text.includes('default bike: keiser'), 'default bike fallback is announced');
  } finally {
    console.log = originalLog;
    console.warn = originalWarn;
  }
  t.end();
});

test('quietDiscovery suppresses repeated autodetect scan noise', async (t) => {
  const noble = new EventEmitter();
  noble.startScanningAsync = async () => {};
  noble.stopScanningAsync = async () => {};

  const logs = [];
  const originalLog = console.log;
  const originalWarn = console.warn;
  console.log = (...args) => { logs.push(args.join(' ')); };
  console.warn = (...args) => { logs.push(args.join(' ')); };
  try {
    const pending = createBikeClient(
      {bike: 'autodetect', defaultBike: 'keiser', bikeConnectTimeout: 0.003, pelotonPath: undefined, quietDiscovery: true},
      noble
    );
    setTimeout(() => {
      noble.emit('discover', {
        address: 'aa:bb:cc:dd:ee:04',
        advertisement: {localName: 'RandomThing'},
      });
    }, 0);
    const client = await pending;
    // Snapshot before asserting: tape writes assertion lines through
    // console.log on Linux, which this test has temporarily redirected.
    const capturedLogs = logs.slice();
    t.ok(client instanceof KeiserBikeClient, 'still falls back to the default Keiser client');
    t.equal(client.quietDiscovery, true, 'quiet flag is forwarded to the fallback client');
    t.deepEqual(capturedLogs, [], 'autodetect emits no repeated scan lines');
  } finally {
    console.log = originalLog;
    console.warn = originalWarn;
  }
  t.end();
});

test('autodetect warns when the radio sees no advertisements at all', async (t) => {
  const noble = new EventEmitter();
  noble.startScanningAsync = async () => {};
  noble.stopScanningAsync = async () => {};

  const logs = [];
  const originalLog = console.log;
  const originalWarn = console.warn;
  console.log = (...args) => { logs.push(args.join(' ')); };
  console.warn = (...args) => { logs.push(args.join(' ')); };

  try {
    const client = await createBikeClient(
      {bike: 'autodetect', defaultBike: 'keiser', bikeConnectTimeout: 0.002, pelotonPath: undefined},
      noble
    );

    t.ok(client instanceof KeiserBikeClient, 'still falls back to the default bike');
    const text = logs.join('\n');
    t.ok(text.includes('0 BLE device(s) seen'), 'reports zero devices seen');
    t.ok(text.includes('radio saw no advertisements'), 'points the user at the bike/radio');
  } finally {
    console.log = originalLog;
    console.warn = originalWarn;
  }
  t.end();
});

test('autodetect maps a recursive defaultBike of autodetect to keiser', async (t) => {
  const noble = new EventEmitter();
  noble.startScanningAsync = async () => {};
  noble.stopScanningAsync = async () => {};
  const logs = [];
  const originalLog = console.log;
  const originalWarn = console.warn;
  console.log = (...args) => { logs.push(args.join(' ')); };
  console.warn = (...args) => { logs.push(args.join(' ')); };
  try {
    const client = await createBikeClient(
      {bike: 'autodetect', defaultBike: 'autodetect', bikeConnectTimeout: 0.002, pelotonPath: undefined},
      noble
    );
    t.ok(client instanceof KeiserBikeClient, 'recursive fallback resolves to Keiser');
    t.ok(logs.some(line => line.includes('defaultBike cannot be "autodetect"')), 'warns about invalid fallback');
  } finally {
    console.log = originalLog;
    console.warn = originalWarn;
  }
  t.end();
});

test('autodetect reuses the matched peripheral instead of scanning twice', async (t) => {
  const peripheral = {
    id: 'ic4-1',
    address: 'aa:bb:cc:dd:ee:01',
    connectAsync: () => Promise.reject(new Error('connect not part of this test')),
    advertisement: {localName: 'ftms-bike'},
  };
  const noble = new EventEmitter();
  noble.state = 'poweredOn';
  let scans = 0;
  noble.startScanningAsync = async () => {
    scans += 1;
    setImmediate(() => noble.emit('discover', peripheral));
  };
  noble.stopScanning = () => {};

  const client = await createBikeClient({bike: 'autodetect', defaultBike: 'keiser', bikeConnectTimeout: 5}, noble);
  t.equal(scans, 1, 'autodetect performed exactly one scan');
  t.equal(client.preDiscoveredPeripheral, peripheral, 'the matched peripheral is handed to the bike client');
  await client.connect().catch(() => {});
  t.equal(scans, 1, 'connecting to the matched bike does not scan again');
  t.end();
});
