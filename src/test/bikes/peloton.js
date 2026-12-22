import {EventEmitter} from 'events';

import test from '../support/tape.js';
import {decodePeloton, PelotonBikeClient} from '../../bikes/peloton.js';

const CADENCE_FRAME = Buffer.from('f14103323930d0', 'hex');
const POWER_FRAME = Buffer.from('f14405363333323038', 'hex');

function createSerialHarness({openPending = false} = {}) {
  const harness = {port: null, parser: null, delimiterOptions: null};

  class FakePort extends EventEmitter {
    constructor(path, opts) {
      super();
      this.path = path;
      this.opts = opts;
      this.isOpen = false;
      this.writes = [];
      this.closeCalls = 0;
      this.finishOpen = null;
      harness.port = this;
    }
    open(callback) {
      if (openPending) {
        this.finishOpen = () => {
          this.isOpen = true;
          callback();
        };
      } else {
        this.isOpen = true;
        callback();
      }
    }
    close(callback) {
      this.closeCalls += 1;
      this.isOpen = false;
      if (callback) callback();
    }
    write(data, callback) {
      this.writes.push(data);
      if (callback) callback();
    }
    drain(callback) {
      if (callback) callback();
    }
    pipe(parser) {
      this.parser = parser;
      return parser;
    }
  }

  class FakeDelimiter extends EventEmitter {
    constructor(options) {
      super();
      harness.delimiterOptions = options;
      harness.parser = this;
    }
  }

  return {
    harness,
    createClient: (options = {}) => new PelotonBikeClient('/dev/ttyUSB0', {
      SerialPort: FakePort,
      Delimiter: FakeDelimiter,
      statsTimeout: 0.05,
      ...options,
    }),
  };
}

test('decodePeloton() parses Peloton stats messages', t => {
  t.plan(2);
  const bufPower = Buffer.from('f14405363333323038', 'hex');
  const power = decodePeloton(bufPower, bufPower[2], true);
  const bufRPM = Buffer.from('f14103323930d0', 'hex');
  const cadence = decodePeloton(bufRPM, bufRPM[2], false);
  t.equal(power, 233.6, 'power (watts)');
  t.equal(cadence, 92, 'cadence (rpm)');
});

test('decodePeloton() returns undefined on truncated frames instead of NaN', t => {
  t.plan(1);
  // Power message claims 5 digits but only 3 bytes are present.
  const truncated = Buffer.from('f14405363332', 'hex');
  t.equal(decodePeloton(truncated, truncated[2], true), undefined, 'no NaN propagation');
});

test('PelotonBikeClient connects, polls, disconnects, and clears timers', async t => {
  const {harness, createClient} = createSerialHarness();
  const client = createClient();
  await client.connect();
  t.equal(client.state, 'connected', 'reports connected');
  t.equal(harness.port.isOpen, true, 'port opened');
  t.ok(harness.parser, 'delimiter parser attached');
  t.equal(client.address, '/dev/ttyUSB0', 'address getter uses the port path');
  await client.disconnect();
  t.equal(client.state, 'disconnected', 'disconnects');
  t.equal(harness.port.closeCalls, 1, 'port closed once');
  t.notOk(client.intervalHandles.poll, 'polling interval cleared');
  t.doesNotThrow(() => client.address, 'address getter is safe after disconnect');
  t.end();
});

test('PelotonBikeClient can cancel a connect while the serial port is opening', async t => {
  const {harness, createClient} = createSerialHarness({openPending: true});
  const client = createClient();
  const connecting = client.connect();
  await Promise.resolve();
  t.equal(client.state, 'connecting', 'connecting state is visible');
  const disconnecting = client.disconnect();
  harness.port.finishOpen();
  const outcome = await connecting.then(() => 'resolved', error => error);
  await disconnecting;
  t.match(outcome?.message, /cancelled/, 'connect rejects when cancelled');
  t.equal(harness.port.closeCalls, 1, 'late-open port is closed');
  t.equal(client.state, 'disconnected', 'client ends disconnected');
  t.notOk(client.intervalHandles.poll, 'no polling interval was left behind');
  t.end();
});

test('PelotonBikeClient routes serial errors and closes instead of crashing', async t => {
  const {harness, createClient} = createSerialHarness();
  const client = createClient();
  let disconnects = 0;
  client.on('disconnect', () => disconnects++);
  await client.connect();
  t.doesNotThrow(() => harness.port.emit('error', new Error('EIO')), 'error event is handled');
  await new Promise(resolve => setImmediate(resolve));
  t.equal(client.state, 'disconnected', 'client disconnects after a serial error');
  t.equal(disconnects, 1, 'disconnect emitted once');
  t.notOk(client.intervalHandles.poll, 'polling stopped');
  t.end();
});

test('PelotonBikeClient ignores malformed frames without corrupting metrics', async t => {
  const {harness, createClient} = createSerialHarness();
  const client = createClient();
  const stats = [];
  client.on('stats', value => stats.push(value));
  await client.connect();

  harness.parser.emit('data', CADENCE_FRAME);
  harness.parser.emit('data', POWER_FRAME);
  t.equal(client.cadence, 92, 'valid cadence decoded');
  t.equal(client.power, 233.6, 'valid power decoded');

  const before = stats.length;
  t.doesNotThrow(() => harness.parser.emit('data', Buffer.from('f1', 'hex')), 'short frame ignored');
  harness.parser.emit('data', Buffer.from('f141033239', 'hex')); // truncated declared digits
  harness.parser.emit('data', Buffer.from('f141033a3930', 'hex')); // invalid digit
  t.equal(stats.length, before, 'invalid frames do not emit stats');
  t.equal(client.cadence, 92, 'cadence remains intact');
  t.equal(client.power, 233.6, 'power remains intact');

  await client.disconnect();
  t.end();
});

test('PelotonBikeClient expires power and cadence independently', async t => {
  const {harness, createClient} = createSerialHarness();
  const client = createClient({statsTimeout: 0.04});
  const stats = [];
  client.on('stats', value => stats.push(value));
  await client.connect();

  harness.parser.emit('data', CADENCE_FRAME);
  harness.parser.emit('data', POWER_FRAME);
  await new Promise(resolve => setTimeout(resolve, 25));
  harness.parser.emit('data', POWER_FRAME); // refresh power only
  await new Promise(resolve => setTimeout(resolve, 25)); // cadence should be stale now

  t.equal(client.cadence, 0, 'stale cadence resets to zero');
  t.equal(client.power, 233.6, 'fresh power is kept');
  const latest = stats[stats.length - 1];
  t.equal(latest.cadence, 0, 'zero cadence is emitted');
  t.equal(latest.power, 233.6, 'fresh power is emitted');

  await client.disconnect();
  t.end();
});
