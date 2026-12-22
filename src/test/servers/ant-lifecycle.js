import test from '../support/tape.js';
import {EventEmitter} from 'events';
import {AntServer} from '../../servers/ant/index.js';

class FakeStick extends EventEmitter {
  constructor() {
    super();
    this.writes = [];
    this.closeCalls = 0;
    this.failWrites = false;
    this.failClose = false;
  }

  write(message) {
    if (this.failWrites) {
      throw new Error('USB endpoint unavailable');
    }
    this.writes.push(message);
  }

  close() {
    this.closeCalls++;
    if (this.failClose) {
      throw new Error('cannot close an unplugged ANT stick');
    }
    this.emit('shutdown');
  }
}

function messageId(buffer) {
  return buffer[2];
}

test('AntServer waits for app start on initial stick startup event', t => {
  const stick = new FakeStick();
  const server = new AntServer(stick);
  t.doesNotThrow(() => stick.emit('startup'), 'startup event is handled');
  t.equal(server.isRunning, false, 'initial startup does not start broadcasting by itself');
  t.equal(stick.writes.length, 0, 'no channel setup written before start()');
  t.end();
});

test('AntServer contains stick SYNC-missing errors and recovers on startup', t => {
  const stick = new FakeStick();
  const server = new AntServer(stick);
  server.start();
  t.ok(server.isRunning, 'server started');
  t.equal(stick.writes.length, 30, 'six channels configured');
  t.doesNotThrow(() => stick.emit('error', {error: 'SYNC missing', context: Buffer.from([0])}),
    'stick error event is caught by the error listener');
  t.equal(server.isRunning, false, 'faulted stick marks the server stopped');
  const writesAfterFault = stick.writes.length;
  server.onBroadcastInterval();
  server.onSpeedCadenceInterval();
  server.onHrmInterval();
  server.onFecInterval();
  t.equal(stick.writes.length, writesAfterFault, 'ticks do not write to a faulted stick');

  t.doesNotThrow(() => stick.emit('startup'), 'restart event is handled');
  t.ok(server.isRunning, 'server recovers after stick startup');
  t.equal(stick.writes.length, writesAfterFault + 30, 'channel setup is resent on recovery');
  server.onBroadcastInterval();
  t.equal(stick.writes.length, writesAfterFault + 31, 'broadcasts resume after recovery');
  server.close();
  t.end();
});

test('AntServer reinitializes channels when a running stick self-resets and re-emits startup', t => {
  const stick = new FakeStick();
  const server = new AntServer(stick);
  server.start();
  const initialWrites = stick.writes.length;
  t.equal(initialWrites, 30, 'initial channel setup written');
  t.doesNotThrow(() => stick.emit('startup'), 'self-reset startup event is handled');
  t.ok(server.isRunning, 'server stays running');
  t.equal(stick.writes.length, initialWrites + 30, 'all channel setup messages are resent after self-reset');
  const resent = stick.writes.slice(initialWrites);
  t.equal(messageId(resent[0]), 0x42, 'resent sequence starts with assign channel');
  t.ok(resent.some(message => messageId(message) === 0x43
      && message[4] === (8118 & 0xff) && message[5] === (8118 >> 8)),
  'Bike Speed period 8118 is reprogrammed');
  t.ok(resent.some(message => messageId(message) === 0x43
      && message[4] === (8102 & 0xff) && message[5] === (8102 >> 8)),
  'Bike Cadence period 8102 is reprogrammed');
  server.onBroadcastInterval();
  t.equal(stick.writes.length, initialWrites + 31, 'broadcasts continue after channel reinitialization');
  server.close();
  t.end();
});

test('AntServer handles an unplug mid-ride, suppresses writes and closes without throwing', t => {
  const stick = new FakeStick();
  const server = new AntServer(stick);
  server.start();
  const setupWrites = stick.writes.length;
  stick.failWrites = true;
  t.doesNotThrow(() => server.onBroadcastInterval(), 'write failure during a tick does not throw');
  t.equal(server.isRunning, false, 'write failure marks the server stopped');
  t.equal(stick.writes.length, setupWrites, 'failed write did not record a message');
  t.doesNotThrow(() => {
    server.onBroadcastInterval();
    server.onSpeedCadenceInterval();
    server.onHrmInterval();
    server.onFecInterval();
  }, 'subsequent ticks are ignored while suspended');
  t.equal(stick.writes.length, setupWrites, 'no writes attempted while suspended');

  stick.failWrites = false;
  stick.emit('startup');
  t.ok(server.isRunning, 'stick startup after unplug restores broadcasting');
  t.equal(stick.writes.length, setupWrites + 30, 'channels are reconfigured after unplug recovery');
  server.onBroadcastInterval();
  t.equal(stick.writes.length, setupWrites + 31, 'broadcast works again');

  stick.failClose = true;
  t.doesNotThrow(() => server.close(), 'close() does not throw when the unplugged stick close fails');
  t.equal(server.isRunning, false, 'server stopped by close');
  t.equal(stick.closeCalls, 1, 'stick close attempted once');
  t.equal(stick.listenerCount('error'), 0, 'error listener removed on close');
  t.equal(stick.listenerCount('startup'), 0, 'startup listener removed on close');
  t.end();
});

test('AntServer close() and stop() are safe when stick writes and close throw', t => {
  const stick = new FakeStick();
  const server = new AntServer(stick);
  server.start();
  stick.failWrites = true;
  stick.failClose = true;
  t.doesNotThrow(() => server.stop(), 'stop does not throw when close/unassign writes fail');
  t.equal(server.isRunning, false, 'server stopped');
  t.doesNotThrow(() => server.close(), 'close does not throw when stick close throws');
  t.equal(stick.closeCalls, 1, 'close called once');
  t.end();
});

test('AntServer close() works on sticks without EventEmitter support', t => {
  const stick = {writes: [], write(message) { this.writes.push(message); }};
  const server = new AntServer(stick);
  server.start();
  t.ok(server.isRunning, 'started');
  t.doesNotThrow(() => server.close(), 'close is safe without on/removeListener/close methods');
  t.equal(server.isRunning, false, 'stopped by close');
  t.end();
});
