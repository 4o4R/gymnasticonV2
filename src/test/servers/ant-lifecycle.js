import test from '../support/tape.js';
import {EventEmitter} from 'events';
import {AntServer} from '../../servers/ant/index.js';
import {DynamicAntStick} from '../../util/ant-stick.js';

class FakeStick extends EventEmitter {
  constructor() {
    super();
    this.writes = [];
    this.closeCalls = 0;
    this.resetCalls = 0;
    this.failWrites = false;
    this.failClose = false;
  }

  write(message) {
    if (this.failWrites) {
      throw new Error('USB endpoint unavailable');
    }
    this.writes.push(message);
  }

  reset() {
    this.resetCalls++;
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

class FakeUsbAntStick extends EventEmitter {
  constructor(present, log) {
    super();
    this.present = present;
    this.log = log;
    this.closeCalls = 0;
    this.opened = false;
    this.idVendor = 0x0fcf;
    this.idProduct = 0x1009;
    this.device = {busNumber: 1, deviceAddress: 7};
  }

  is_present() {
    return this.present;
  }

  getDevices() {
    // gd-ant-plus filters USBDriver.deviceInUse, so an open device is omitted.
    return this.opened ? [] : (this.present ? [this.device] : []);
  }

  open() {
    this.opened = true;
    this.log.opened.push(this);
    return true;
  }

  write(message) {
    this.lastWrite = message;
  }

  close() {
    this.closeCalls += 1;
    this.opened = false;
    this.emit('shutdown');
    // Mirrors gd-ant-plus unblocking the USB device synchronously after the
    // shutdown event in the same call stack.
    this.log.released = true;
  }
}

test('DynamicAntStick lazily selects GarminStick3 then falls back to GarminStick2', async t => {
  const log = {opened: [], released: false};
  const state = {stick3Present: false};
  const Ant = {
    GarminStick3: class extends FakeUsbAntStick {
      constructor() { super(state.stick3Present, log); }
    },
    GarminStick2: class extends FakeUsbAntStick {
      constructor() { super(true, log); }
    },
  };
  const dynamic = new DynamicAntStick(Ant);
  t.equal(dynamic.is_present(), true, 'falls back to the Stick2 probe when Stick3 is absent');
  t.equal(dynamic.open(), true, 'open selects the available fallback');
  t.equal(log.opened.length, 1, 'only the available stick is opened');
  t.ok(log.opened[0] instanceof Ant.GarminStick2, 'Stick2 opened');
  t.equal(await dynamic.close(), true, 'close resolves after shutdown cleanup');
  t.end();
});

test('DynamicAntStick prefers a late-appearing GarminStick3 and waits for shutdown cleanup', async t => {
  const log = {opened: [], released: false};
  const state = {stick3Present: false};
  const Ant = {
    GarminStick3: class extends FakeUsbAntStick {
      constructor() { super(state.stick3Present, log); }
    },
    GarminStick2: class extends FakeUsbAntStick {
      constructor() { super(true, log); }
    },
  };
  const dynamic = new DynamicAntStick(Ant);
  t.equal(dynamic.is_present(), true, 'fallback probe works before Stick3 appears');
  state.stick3Present = true;
  t.equal(dynamic.open(), true, 'open re-probes lazily');
  const selected = log.opened[0];
  t.ok(selected instanceof Ant.GarminStick3, 'Stick3 preferred once present');
  t.equal(dynamic.is_present(), true, 'open stick stays present without a new probe');

  const events = [];
  dynamic.on('shutdown', () => events.push('shutdown'));
  let resolved = false;
  const closing = dynamic.close().then(result => {
    resolved = true;
    return result;
  });
  t.equal(resolved, false, 'close does not resolve before shutdown cleanup');
  t.equal(await closing, true, 'close resolves once the stick is released');
  t.equal(events.length, 1, 'shutdown is forwarded');
  t.equal(selected.closeCalls, 1, 'underlying close called once');
  t.equal(log.released, true, 'await close includes post-shutdown unblock');
  t.equal(dynamic.stick, null, 'released stick reference is cleared');
  for (const event of ['read', 'error', 'startup', 'shutdown']) {
    t.equal(selected.listenerCount(event), 0, `close detaches the underlying ${event} listener`);
  }
  t.end();
});

test('DynamicAntStick contains a synchronous open failure', t => {
  class FailingStick extends EventEmitter {
    constructor() {
      super();
      FailingStick.last = this;
    }
    is_present() { return true; }
    open() { throw new Error('USB busy'); }
  }
  const dynamic = new DynamicAntStick({GarminStick3: FailingStick});
  const errors = [];
  dynamic.on('error', error => errors.push(error));
  t.equal(dynamic.open(), false, 'open reports failure');
  t.equal(errors.length, 1, 'open error is emitted for the server to recover');
  t.equal(dynamic.stick, null, 'failed stick is not retained');
  for (const event of ['read', 'error', 'startup', 'shutdown']) {
    t.equal(FailingStick.last.listenerCount(event), 0, `failed open detaches the ${event} listener`);
  }

  class RefusingStick extends EventEmitter {
    constructor() {
      super();
      RefusingStick.last = this;
    }
    is_present() { return true; }
    open() { return false; }
  }
  const refusing = new DynamicAntStick({GarminStick3: RefusingStick});
  t.equal(refusing.open(), false, 'open can refuse without throwing');
  for (const event of ['read', 'error', 'startup', 'shutdown']) {
    t.equal(RefusingStick.last.listenerCount(event), 0, `refused open detaches the ${event} listener`);
  }
  t.end();
});

test('DynamicAntStick detaches timed-out closes so an old stick cannot finish a new one', async t => {
  const sticks = [];
  class ManualStick extends EventEmitter {
    constructor() {
      super();
      this.closeCalls = 0;
      sticks.push(this);
    }
    is_present() { return true; }
    open() { return true; }
    close() { this.closeCalls += 1; }
  }
  const dynamic = new DynamicAntStick({GarminStick3: ManualStick}, {closeFallbackMs: 10});
  t.equal(dynamic.open(), true, 'first stick opens');
  const oldStick = sticks[0];
  // close() unrefs its fallback timer; keep the event loop alive so the
  // awaited fallback actually fires when this file runs on its own.
  const keepAlive = setTimeout(() => {}, 1000);
  const oldClosing = dynamic.close();
  const oldResult = await oldClosing;
  clearTimeout(keepAlive);
  t.equal(oldResult, false, 'close fallback resolves false when shutdown never arrives');
  t.equal(oldStick.closeCalls, 1, 'old close was issued');
  t.equal(oldStick.listenerCount('shutdown'), 0, 'timed-out close detaches the old shutdown listener');
  t.equal(dynamic.stick, null, 'timed-out stick reference is cleared');

  t.equal(dynamic.open(), true, 'a new stick opens after the fallback');
  dynamic.closeFallbackMs = 1000;
  const newStick = sticks[1];
  t.ok(newStick && newStick !== oldStick, 'a distinct stick was selected');
  const events = [];
  dynamic.on('shutdown', () => events.push('shutdown'));
  let newResolved = false;
  const newClosing = dynamic.close().then(result => {
    newResolved = true;
    return result;
  });
  oldStick.emit('shutdown');
  await new Promise(resolve => setImmediate(resolve));
  t.equal(newResolved, false, 'late shutdown from the old stick cannot resolve the new close');
  t.equal(events.length, 0, 'late old-stick events are not forwarded');
  newStick.emit('shutdown');
  t.equal(await newClosing, true, 'new stick shutdown resolves its own close');
  t.equal(events.length, 1, 'new stick shutdown is forwarded');
  t.end();
});

test('AntServer waits for app start on initial stick startup event', t => {
  const stick = new FakeStick();
  const server = new AntServer(stick);
  t.doesNotThrow(() => stick.emit('startup'), 'startup event is handled');
  t.equal(server.isRunning, false, 'initial startup does not start broadcasting by itself');
  t.equal(stick.writes.length, 0, 'no channel setup written before start()');
  t.end();
});

test('DynamicAntStick probes hardware presence using static device identity', async t => {
  let behavior = 'match';
  const openDevice = {busNumber: 1, deviceAddress: 4};
  const otherDevices = [
    {busNumber: 1, deviceAddress: 9},
    {busNumber: 2, deviceAddress: 4},
  ];
  class ProbeStick extends EventEmitter {
    constructor() {
      super();
      this.idVendor = 0x0fcf;
      this.idProduct = 0x1009;
    }
    is_present() { return true; }
    getDevices() { return []; }
    open() {
      this.device = openDevice;
      return true;
    }
    close() { this.emit('shutdown'); }
    static listDevices(filterFn) {
      if (behavior === 'throw') {
        throw new Error('transient libusb error');
      }
      const devices = behavior === 'match' ? [openDevice] : otherDevices;
      return devices.filter(filterFn || (() => true));
    }
  }
  const dynamic = new DynamicAntStick({GarminStick3: ProbeStick});
  t.equal(dynamic.probePresence(), false, 'presence probe is false before open');
  t.equal(dynamic.open(), true, 'stick opens');
  t.equal(dynamic.probePresence(), true, 'matching busNumber/deviceAddress reports present');
  behavior = 'different';
  t.equal(dynamic.probePresence(), false, 'different busNumber/deviceAddress reports absent');
  behavior = 'throw';
  t.equal(dynamic.probePresence(), true, 'static listDevices errors count as present');
  await dynamic.close();

  class VendorStick extends EventEmitter {
    constructor() {
      super();
      this.idVendor = 0x0fcf;
      this.idProduct = 0x1009;
    }
    is_present() { return true; }
    open() { return true; }
    close() { this.emit('shutdown'); }
    static listDevices(filterFn) {
      return [{deviceDescriptor: {idVendor: 0x0fcf, idProduct: 0x1009}}].filter(filterFn || (() => true));
    }
  }
  const vendor = new DynamicAntStick({GarminStick3: VendorStick});
  t.equal(vendor.open(), true, 'vendor-fallback stick opens');
  t.equal(vendor.probePresence(), true, 'vendor/product ID fallback reports present');
  await vendor.close();

  class NoListStick extends EventEmitter {
    constructor() {
      super();
      this.idVendor = 0x0fcf;
      this.idProduct = 0x1009;
    }
    is_present() { return true; }
    open() { return true; }
    close() { this.emit('shutdown'); }
  }
  const noList = new DynamicAntStick({GarminStick3: NoListStick});
  t.equal(noList.open(), true, 'no-list stick opens');
  t.equal(noList.probePresence(), true, 'missing static listDevices cannot prove absence');
  await noList.close();
  t.end();
});

test('AntServer keeps broadcasting after one SYNC-missing error without resetting', t => {
  const stick = new FakeStick();
  const server = new AntServer(stick);
  server.start();
  t.ok(server.isRunning, 'server started');
  t.equal(stick.writes.length, 30, 'six channels configured');
  t.doesNotThrow(() => stick.emit('error', {error: 'SYNC missing', context: Buffer.from([0])}),
    'stick error event is caught by the error listener');
  t.equal(server.isRunning, true, 'a single framing glitch does not suspend the server');
  t.equal(stick.resetCalls, 0, 'a single glitch does not reset the stick');
  server.onBroadcastInterval();
  server.onSpeedCadenceInterval();
  server.onHrmInterval();
  server.onFecInterval();
  t.equal(stick.writes.length, 36, 'all profile ticks keep writing after the glitch');
  server.close();
  t.end();
});

test('AntServer keeps broadcasting and never resets after repeated SYNC-missing errors', t => {
  let now = 1000;
  const stick = new FakeStick();
  const server = new AntServer(stick, {now: () => now});
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => warnings.push(args.join(' '));
  try {
    server.start();
    const initialWrites = stick.writes.length;
    t.equal(initialWrites, 30, 'initial channel setup written');
    for (let i = 0; i < 10; i++) {
      stick.emit('error', {error: 'SYNC missing', context: Buffer.from([i])});
      now += 500;
    }
    t.equal(stick.resetCalls, 0, 'repeated framing errors never reset the stick');
    t.equal(server.isRunning, true, 'server remains running');
    t.equal(server._suspended, false, 'server is not suspended');
    server.onBroadcastInterval();
    server.onSpeedCadenceInterval();
    server.onHrmInterval();
    server.onFecInterval();
    t.equal(stick.writes.length, initialWrites + 6, 'broadcast timers keep writing after framing errors');
    t.equal(warnings.length, 1, 'at most one warning is logged inside the 10s window');
    t.match(warnings[0], /framing warning.*keeping channels active/i, 'warning includes framing error details');
    now += 10000;
    stick.emit('error', {error: 'SYNC missing', context: Buffer.from([11])});
    t.equal(warnings.length, 2, 'warning is rate-limited to one per 10s');
    t.equal(stick.resetCalls, 0, 'still no reset after the warning window');
  } finally {
    console.warn = originalWarn;
  }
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
