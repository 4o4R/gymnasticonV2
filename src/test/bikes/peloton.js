import {EventEmitter} from 'events';

import test from '../support/tape.js';
import {decodePeloton, PelotonBikeClient, validatePelotonFrame} from '../../bikes/peloton.js';

const CADENCE_FRAME = Buffer.from('f14103323930d0', 'hex');
const POWER_FRAME = Buffer.from('f14405363333323038', 'hex');

function createSerialHarness({openPending = false, failWrites = false} = {}) {
  const harness = {port: null, ports: [], parser: null, delimiterOptions: null, failWrites};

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
      harness.ports.push(this);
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
      if (harness.failWrites) {
        if (callback) callback(new Error('EIO'));
        return;
      }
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

test('validatePelotonFrame() checks F1 header, length, checksum, terminator, and digits', t => {
  t.plan(10);
  t.ok(validatePelotonFrame(CADENCE_FRAME), 'known-good cadence response (F1, 3 digits, checksum D0) is valid');
  t.ok(validatePelotonFrame(POWER_FRAME), 'known-good power response (F1, 5 digits, checksum 38) is valid');
  t.ok(validatePelotonFrame(Buffer.from('f14103323930d0f6', 'hex')), 'raw capture with F6 terminator is accepted');
  const badHeader = Buffer.from(CADENCE_FRAME);
  badHeader[0] = 0xf5;
  t.notOk(validatePelotonFrame(badHeader), 'F5 request header is rejected');
  const badChecksum = Buffer.from(CADENCE_FRAME);
  badChecksum[badChecksum.length - 1] ^= 0x01;
  t.notOk(validatePelotonFrame(badChecksum), 'checksum mismatch is rejected');
  t.notOk(validatePelotonFrame(Buffer.from('f14103323930', 'hex')), 'missing checksum byte is rejected');
  t.notOk(validatePelotonFrame(Buffer.from('f14106323930d0', 'hex')), 'length byte not matching frame length is rejected');
  t.notOk(validatePelotonFrame(Buffer.from('f141033a3930', 'hex')), 'non-digit payload is rejected');
  const badTerminator = Buffer.from('f14103323930d0f7', 'hex');
  t.notOk(validatePelotonFrame(badTerminator), 'raw frame with wrong terminator is rejected');
  const extraByte = Buffer.concat([CADENCE_FRAME, Buffer.from([0x00])]);
  t.notOk(validatePelotonFrame(extraByte), 'trailing garbage is rejected');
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
  t.notOk(client.intervalHandles.has('poll'), 'polling interval cleared');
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
  t.notOk(client.intervalHandles.has('poll'), 'no polling interval was left behind');
  t.end();
});

test('PelotonBikeClient suppresses disconnect when a serial error aborts an in-progress connect', async t => {
  const {harness, createClient} = createSerialHarness({openPending: true});
  const client = createClient();
  let disconnects = 0;
  client.on('disconnect', () => { disconnects += 1; });
  const connecting = client.connect();
  await Promise.resolve();
  t.equal(client.state, 'connecting', 'connect is in progress');
  harness.port.emit('error', new Error('EIO while opening'));
  t.equal(client.state, 'disconnected', 'failed connect clears the state synchronously');
  harness.port.finishOpen();
  const outcome = await connecting.then(() => null, error => error);
  t.match(outcome?.message, /cancelled/, 'late open after the failure rejects the connect');
  await new Promise(resolve => setImmediate(resolve));
  t.equal(disconnects, 0, 'connect failure does not emit a bogus disconnect');
  t.ok(harness.port.closeCalls >= 1, 'port is released');
  t.notOk(client.intervalHandles.has('poll'), 'no polling interval is left running');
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
  t.notOk(client.intervalHandles.has('poll'), 'polling stopped');
  t.end();
});

test('PelotonBikeClient write failures do not leave an unhandled serial error', async t => {
  const {harness, createClient} = createSerialHarness({failWrites: true});
  const client = createClient();
  let disconnects = 0;
  client.on('disconnect', () => disconnects++);
  await client.connect();

  t.doesNotThrow(() => client.pollMetric(harness.port), 'a failed write is handled');
  t.equal(client.state, 'disconnected', 'write failure tears down the link');
  await new Promise(resolve => setImmediate(resolve));
  t.equal(disconnects, 1, 'one disconnect is emitted after the port closes');
  t.doesNotThrow(() => harness.port.emit('error', new Error('late serial write error')),
    'a late error event from the closing port is absorbed instead of crashing');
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
  const wrongHeader = Buffer.from(CADENCE_FRAME);
  wrongHeader[0] = 0x00;
  harness.parser.emit('data', wrongHeader); // valid checksum, wrong F1 header
  const badChecksum = Buffer.from(CADENCE_FRAME);
  badChecksum[badChecksum.length - 1] ^= 0xff;
  harness.parser.emit('data', badChecksum); // valid header/digits, bad checksum
  const badPowerChecksum = Buffer.from(POWER_FRAME);
  badPowerChecksum[2] = 0x04; // declared digit count no longer matches frame
  harness.parser.emit('data', badPowerChecksum);
  t.equal(stats.length, before, 'invalid frames do not emit stats');
  t.equal(client.cadence, 92, 'cadence remains intact');
  t.equal(client.power, 233.6, 'power remains intact');

  await client.disconnect();
  t.end();
});

test('PelotonBikeClient ignores bad-checksum frames instead of refreshing the metric timeout', async t => {
  const {harness, createClient} = createSerialHarness();
  const client = createClient({statsTimeout: 0.04});
  const stats = [];
  client.on('stats', value => stats.push(value));
  await client.connect();

  harness.parser.emit('data', CADENCE_FRAME);
  const before = stats.length;
  const badCadence = Buffer.from(CADENCE_FRAME);
  badCadence[badCadence.length - 1] ^= 0x01;
  harness.parser.emit('data', badCadence);
  harness.parser.emit('data', POWER_FRAME);
  t.equal(stats.length, before + 1, 'only the valid power frame emits stats');
  t.equal(client.cadence, 92, 'cadence did not accept the corrupt frame');
  await new Promise(resolve => setTimeout(resolve, 60));
  t.equal(client.cadence, 0, 'cadence still expires at its own timeout');
  await client.disconnect();
  t.end();
});

test('PelotonBikeClient late cancelled open does not flip a newer connection to disconnected', async t => {
  const {harness, createClient} = createSerialHarness({openPending: true});
  const client = createClient();

  const connectingA = client.connect();
  await Promise.resolve();
  const portA = harness.ports[0];
  t.ok(portA, 'first connect created a port');
  const disconnectingA = client.disconnect();
  await disconnectingA;
  t.equal(client.state, 'disconnected', 'cancel before open completes ends disconnected');

  const connectingB = client.connect();
  await Promise.resolve();
  const portB = harness.ports[1];
  t.ok(portB && portB !== portA, 'second connect created a new port');
  portB.finishOpen();
  await connectingB;
  t.equal(client.state, 'connected', 'second connection is established');

  portA.finishOpen();
  const outcomeA = await connectingA.then(() => null, error => error);
  t.match(outcomeA?.message, /cancelled/, 'late open rejects the cancelled connect');
  t.equal(portA.closeCalls, 1, 'late-opened cancelled port is closed');
  t.equal(portB.isOpen, true, 'newer port stays open');
  t.equal(client.state, 'connected', 'late cancelled open does not flip the newer connection');
  t.ok(client.intervalHandles.has('poll'), 'newer polling remains active');
  t.doesNotThrow(() => {
    harness.parser.emit('data', CADENCE_FRAME);
  }, 'newer parser still receives frames');
  t.equal(client.cadence, 92, 'newer connection still decodes telemetry');

  await client.disconnect();
  t.equal(client.state, 'disconnected', 'clean teardown works');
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
