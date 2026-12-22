import {EventEmitter} from 'events';
import util from 'util';

import test from '../support/tape.js';
import {FlywheelBikeClient, parse} from '../../bikes/flywheel.js';

test('parse() parses Flywheel stats messages', t => {
  t.plan(3);
  const buf = Buffer.from('ff1f0c0122000000000000005a00000000000000000000000000000a000000016155', 'hex');
  const {type, payload: {power, cadence}} = parse(buf);
  t.equal(type, 'stats', 'message type');
  t.equal(power, 290, 'power (watts)');
  t.equal(cadence, 90, 'cadence (rpm)');
});

test('parse() rejects short Flywheel frames gracefully (no RangeError crash)', t => {
  t.plan(1);
  // Stats magic prefix followed by a truncated payload.
  const buf = Buffer.from('ff1f0c0122', 'hex');
  t.throws(() => parse(buf), /unable to parse message/, 'throws the graceful parse error, not RangeError');
});

test('FlywheelBikeClient.connect() connects without passing noble options', async t => {
  const {noble, peripheral} = createFlywheelHarness();
  const client = new FlywheelBikeClient(noble, (p) => p.advertisement.localName === 'Flywheel 1');

  await client.connect();

  t.equal(peripheral.connectArgs.length, 0, 'connectAsync() invoked with no arguments (noble connect() takes only a callback)');
  t.equal(peripheral.state, 'connected', 'the link is up');
  t.equal(client.state, 'connected', 'client reports connected');

  await client.disconnect();
  t.end();
});

test('FlywheelBikeClient selects UART TX/RX by UUID regardless of characteristic order', async t => {
  for (const swapped of [false, true]) {
    const {noble, tx, rx} = createFlywheelHarness({swapCharacteristics: swapped});
    const writes = [];
    rx.writeAsync = async (data) => { writes.push(data); };
    const client = new FlywheelBikeClient(noble, (p) => p.advertisement.localName === 'Flywheel 1');
    await client.connect();

    t.equal(client.tx, tx, `notify (TX) characteristic selected by UUID (swapped=${swapped})`);
    t.equal(client.rx, rx, `write (RX) characteristic selected by UUID (swapped=${swapped})`);
    t.ok(tx.subscribed, `only the notify characteristic was subscribed (swapped=${swapped})`);

    const stats = [];
    client.on('stats', value => stats.push(value));
    const active = Buffer.from('ff1f0c0122000000000000005a00000000000000000000000000000a000000016155', 'hex');
    tx.emit('read', active);
    t.equal(stats.length, 1, `notifications from TX are parsed (swapped=${swapped})`);
    await client.send(Buffer.from('0102', 'hex'));
    t.equal(writes.length, 1, `send() writes to RX (swapped=${swapped})`);
    t.deepEqual(writes[0], Buffer.from('0102', 'hex'), `send() payload reaches RX (swapped=${swapped})`);
    await client.disconnect();
  }
  t.end();
});

test('FlywheelBikeClient applies the power/cadence dropout filter on receive', async t => {
  const {noble, tx} = createFlywheelHarness();
  const client = new FlywheelBikeClient(noble, (p) => p.advertisement.localName === 'Flywheel 1');
  const stats = [];
  client.on('stats', value => stats.push(value));
  await client.connect();

  const active = Buffer.from('ff1f0c0122000000000000005a00000000000000000000000000000a000000016155', 'hex');
  const zero = Buffer.from(active);
  zero.writeUInt16BE(0, 3);
  zero.writeUInt8(0, 12);

  tx.emit('read', active);
  tx.emit('read', zero);
  t.equal(stats[1].power, 290, 'first zero power sample is masked');
  t.equal(stats[1].cadence, 90, 'first zero cadence sample is masked');
  tx.emit('read', zero);
  t.equal(stats[2].power, 0, 'second consecutive zero is reported');
  t.equal(stats[2].cadence, 0, 'second consecutive zero cadence is reported');

  await client.disconnect();
  t.end();
});

test('FlywheelBikeClient warns visibly when the connection-parameter workaround fails', async t => {
  const {noble, peripheral} = createFlywheelHarness();
  peripheral._noble = {_bindings: {_hci: {}, _handles: {}}};
  const warnings = [];
  const client = new FlywheelBikeClient(noble, (p) => p.advertisement.localName === 'Flywheel 1', {
    logger: {info() {}, warn(message) { warnings.push(message); }, error() {}},
  });

  await client.connect();
  t.ok(warnings.some(line => line.includes('Connection-parameter workaround failed')),
    'a missing handle produces a visible warning instead of only debug output');
  t.equal(client.state, 'connected', 'the connection still succeeds');
  await client.disconnect();
  t.end();
});

test('FlywheelBikeClient.connect() rejects with a clear timeout instead of a callback TypeError', async t => {
  const {noble, peripheral} = createFlywheelHarness({completes: false});
  const client = new FlywheelBikeClient(noble, (p) => p.advertisement.localName === 'Flywheel 1', {connectTimeoutMs: 25});

  try {
    await client.connect();
    t.fail('connect() must not hang forever');
  } catch (error) {
    t.match(error.message, /Timed out after \d+ms connecting to/, 'reports the connect budget');
    t.equal(error instanceof TypeError, false, 'not the "callback is not a function" error');
  }
  t.equal(peripheral.disconnectCalls, 1, 'best-effort disconnect so the radio is not left half-open');
  t.equal(client.state, 'disconnected', 'failed connect resets the client state');
  t.equal(peripheral.listenerCount('disconnect'), 0, 'failed connect removes the peripheral listener');
  t.end();
});

test('FlywheelBikeClient cleans up when GATT subscribe fails or the bike disconnects', async t => {
  const failing = createFlywheelHarness();
  failing.tx.subscribeAsync = async () => { throw new Error('subscribe failed'); };
  const client = new FlywheelBikeClient(failing.noble, (p) => p.advertisement.localName === 'Flywheel 1');
  await client.connect().then(
    () => t.fail('connect should reject'),
    error => t.match(error.message, /subscribe failed/, 'subscription failure is surfaced')
  );
  t.equal(client.state, 'disconnected', 'failed connect returns to disconnected');
  t.equal(client.tx, null, 'TX characteristic is released');
  t.equal(failing.peripheral.disconnectCalls, 1, 'physical link is released');
  t.equal(failing.tx.listenerCount('read'), 0, 'TX read listener is removed');
  t.equal(failing.peripheral.listenerCount('disconnect'), 0, 'peripheral disconnect listener is removed');

  const healthy = createFlywheelHarness();
  const connected = new FlywheelBikeClient(healthy.noble, (p) => p.advertisement.localName === 'Flywheel 1');
  await connected.connect();
  t.equal(healthy.tx.listenerCount('read'), 1, 'connected bike listens for TX packets');
  healthy.peripheral.state = 'disconnected';
  healthy.peripheral.emit('disconnect');
  t.equal(connected.state, 'disconnected', 'unexpected disconnect clears state');
  t.equal(connected.peripheral, null, 'peripheral reference is cleared');
  t.equal(healthy.tx.listenerCount('read'), 0, 'unexpected disconnect removes the TX listener');
  t.end();
});

/**
 * Fake noble peripheral whose connectAsync is util.promisify of a
 * callback-style connect, exactly like @abandonware/noble 1.9.2-10.
 */
function createFakePeripheral({completes = true} = {}) {
  const peripheral = new EventEmitter();
  peripheral.address = 'aa:bb:cc:dd:ee:01';
  peripheral.state = 'disconnected';
  peripheral.connectArgs = null;
  peripheral.disconnectCalls = 0;

  const connect = function connect(callback) {
    if (callback) {
      peripheral.once('connect', (error) => callback(error));
    }
    peripheral.state = 'connecting';
    if (completes) {
      peripheral.state = 'connected';
      peripheral.emit('connect', null);
    }
  };
  const connectAsync = util.promisify(connect);
  peripheral.connect = connect;
  peripheral.connectAsync = function connectAsyncWithRecordedArgs(...args) {
    peripheral.connectArgs = args; // Caller-supplied arguments only, before promisify adds the callback.
    return connectAsync.apply(peripheral, args);
  };
  peripheral.disconnectAsync = async () => {
    peripheral.disconnectCalls += 1;
    peripheral.state = 'disconnected';
    peripheral.emit('disconnect');
  };
  return peripheral;
}

/**
 * Minimal noble + Nordic UART bike stand-in for FlywheelBikeClient.connect().
 */
function createFlywheelHarness({completes = true, swapCharacteristics = false} = {}) {
  const noble = new EventEmitter();
  noble.state = 'poweredOn';
  noble.startScanningAsync = async () => {};
  noble.stopScanningAsync = async () => {};
  noble.stopScanning = () => {};

  const peripheral = createFakePeripheral({completes});
  peripheral.advertisement = {localName: 'Flywheel 1', serviceUuids: ['6e400001b5a3f393e0a9e50e24dcca9e']};

  const tx = new EventEmitter();
  tx.uuid = '6e400003b5a3f393e0a9e50e24dcca9e';
  tx.subscribed = false;
  tx.subscribeAsync = async () => { tx.subscribed = true; };
  const rx = {uuid: '6e400002b5a3f393e0a9e50e24dcca9e', writeAsync: async () => {}};
  const characteristics = swapCharacteristics ? [rx, tx] : [tx, rx];
  peripheral.discoverSomeServicesAndCharacteristicsAsync = async () => ({characteristics});

  setTimeout(() => noble.emit('discover', peripheral), 0);
  return {noble, peripheral, tx, rx};
}
