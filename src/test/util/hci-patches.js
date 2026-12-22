import test from '../support/tape.js';
import {EventEmitter} from 'events';
import {patchHciFilterSize, patchCentralAttRequests, patchCompleteLocalName, patchPeripheralMainHandle, patchCentralConnInterval, patchPeripheralLink} from '../../util/hci-patches.js';
import {guardSharedAdapter} from '../../util/bleno-wrapper.js';

function fakeHci() {
  const written = [];
  const filters = [];
  return {
    written,
    filters,
    _isDevUp: true,
    _socket: {write: (d) => written.push(d), setFilter: (f) => filters.push(f)},
  };
}

test('patchHciFilterSize() pads the 14-byte HCI filter to 16 bytes and re-arms init', t => {
  const hci = fakeHci();
  patchHciFilterSize(hci);
  hci._socket.setFilter(Buffer.alloc(14, 1));
  t.equal(hci.filters[0].length, 16, 'filter padded');
  t.equal(hci._isDevUp, null, 'dev-up poll will redo filter + init');
  t.end();
});

test('guardSharedAdapter() reports missing HCI bindings instead of crashing startup', t => {
  for (const bindings of [
    {_gap: {restartAdvertising() {}, stopAdvertising() {}}},
    {_gap: {restartAdvertising() {}, stopAdvertising() {}}, _hci: {once() {}, removeListener() {}}},
    {_gap: {restartAdvertising() {}, stopAdvertising() {}}, _hci: {once() {}, removeListener() {}}, onDisconnComplete: true},
  ]) {
    const bleno = {_bindings: bindings};
    t.doesNotThrow(() => guardSharedAdapter(bleno), 'incomplete binding is tolerated');
    t.equal(bleno.__gymnasticonAdvertising, undefined, 'incomplete binding is left unpatched');
    t.doesNotThrow(() => guardSharedAdapter({}), 'missing bindings are tolerated');
  }

  const hci = Object.assign(new EventEmitter(), {once: EventEmitter.prototype.once, removeListener: EventEmitter.prototype.removeListener});
  const gap = {
    restartAdvertising() {},
    stopAdvertising() {},
  };
  const bleno = {_bindings: {_gap: gap, _hci: hci, onDisconnComplete() {}}};
  t.doesNotThrow(() => guardSharedAdapter(bleno), 'complete binding is patched');
  t.ok(bleno.__gymnasticonAdvertising, 'complete binding gets health tracking');
  t.end();
});

test('patchCompleteLocalName() turns bleno\'s shortened scan-response name into a complete one', t => {
  const sent = [];
  const gap = {
    startAdvertisingWithEIRData(adv, scan) { sent.push({adv, scan}); },
    startAdvertising(name) { // as bleno: flags only, name as Shortened Local Name in the scan response
      const nameBuffer = Buffer.from(name);
      this.startAdvertisingWithEIRData(Buffer.from('020106', 'hex'), Buffer.concat([Buffer.from([1 + nameBuffer.length, 0x08]), nameBuffer]));
    },
  };
  patchCompleteLocalName(gap);
  gap.startAdvertising('ftmssync', []);
  const complete = Buffer.concat([Buffer.from([9, 0x09]), Buffer.from('ftmssync')]).toString('hex');
  t.equal(sent[0].scan.toString('hex'), complete, 'complete name in the scan response');
  t.equal(sent[0].adv.toString('hex'), '020106' + complete, 'and in the advertisement');
  gap.startAdvertisingWithEIRData(Buffer.from('020106', 'hex'), Buffer.from('0308abcd', 'hex'));
  t.equal(sent[1].scan.toString('hex'), '0308abcd', 'explicit EIR payloads pass through');
  t.end();
});

function fakeGattClass() {
  class Gatt {
    constructor() { this.sent = []; this.handled = []; this._currentCommand = null; }
    onAclStreamData(cid, data) { this.handled.push(data.toString('hex')); }
    writeAtt(data) { this.sent.push(data.toString('hex')); }
    errorResponse(opcode, handle, status) { return Buffer.from([0x01, opcode, handle & 0xff, handle >> 8, status]); }
  }
  return Gatt;
}

test('patchCentralAttRequests() answers peer requests on noble links in multi-role mode', t => {
  const previous = process.env.NOBLE_MULTI_ROLE;
  process.env.NOBLE_MULTI_ROLE = '1';
  try {
    const Gatt = fakeGattClass();
    patchCentralAttRequests(Gatt);
    const gatt = new Gatt();
    gatt.onAclStreamData(4, Buffer.from('02f700', 'hex'));
    t.equal(gatt.sent[0], '030001', 'MTU request answered with 256');
    gatt.onAclStreamData(4, Buffer.from('0a0300', 'hex'));
    t.equal(gatt.sent[1], '010a000006', 'other requests get REQ_NOT_SUPP');
    gatt.onAclStreamData(4, Buffer.from('1b0300aa', 'hex'));
    gatt.onAclStreamData(4, Buffer.from('520300aa', 'hex'));
    t.deepEqual(gatt.handled, ['1b0300aa', '520300aa'], 'notifications and commands reach noble');
  } finally {
    if (previous === undefined) delete process.env.NOBLE_MULTI_ROLE;
    else process.env.NOBLE_MULTI_ROLE = previous;
  }
  t.end();
});

// LE Connection Complete event parameters after the status byte: handle (2), role (1), ...
function connComplete(handle, role) {
  const data = Buffer.alloc(18);
  data.writeUInt16LE(handle, 0);
  data.writeUInt8(role, 2);
  return data;
}

function fakeBlenoHci() {
  return {
    _mainHandle: null,
    processLeConnComplete(status, data) { this._mainHandle = data.readUInt16LE(0); }, // as bleno
  };
}

test('patchPeripheralMainHandle() keeps bleno tracking the central, not noble\'s bike link', t => {
  const hci = fakeBlenoHci();
  patchPeripheralMainHandle(hci);
  hci.processLeConnComplete(0, connComplete(64, 0));
  t.equal(hci._mainHandle, null, 'a bike link before the watch connects is not adopted');
  hci.processLeConnComplete(0, connComplete(65, 1));
  t.equal(hci._mainHandle, 65, 'the watch link is adopted');
  hci.processLeConnComplete(0, connComplete(66, 0));
  t.equal(hci._mainHandle, 65, 'a bike reconnect does not steal the handle');
  t.end();
});

test('patchCentralConnInterval() rewrites LE Create Connection to a 30-50 ms interval', t => {
  const hci = fakeHci();
  patchCentralConnInterval(hci);
  // Captured from noble: 7.5-15 ms interval, 2 s supervision timeout.
  const createConn = Buffer.from('010d20196000300000018026c601dfe00006000c000000c80004000600', 'hex');
  hci._socket.write(createConn);
  const sent = hci.written[0];
  t.equal(sent.readUInt16LE(17), 0x18, 'min interval 30 ms');
  t.equal(sent.readUInt16LE(19), 0x28, 'max interval 50 ms');
  t.equal(sent.subarray(0, 17).toString('hex'), createConn.subarray(0, 17).toString('hex'), 'address and scan params untouched');
  t.equal(sent.subarray(21).toString('hex'), createConn.subarray(21).toString('hex'), 'latency and timeouts untouched');
  t.equal(createConn.readUInt16LE(17), 0x06, 'caller buffer not mutated');
  hci._socket.write(Buffer.from('010c20020001', 'hex'));
  t.equal(hci.written[1].toString('hex'), '010c20020001', 'other commands pass through');
  t.end();
});

function fakeLinkHci() {
  const hci = new EventEmitter();
  hci.queued = [];
  hci.queueAclDataPkt = (handle, cid, data) => hci.queued.push({handle, cid, data});
  return hci;
}

test('patchPeripheralLink() asks the central for a 30-50 ms interval and 4 s timeout', async t => {
  const hci = fakeLinkHci();
  const logs = [];
  patchPeripheralLink(hci, {log: (m) => logs.push(m), delayMs: 5});
  hci.emit('leConnComplete', 0, 64, 0, 'random', 'bike', 30, 0, 2000);
  hci.emit('leConnComplete', 0, 65, 1, 'random', 'garmin', 7.5, 0, 150);
  await new Promise(r => setTimeout(r, 20));
  t.equal(hci.queued.length, 1, 'one request, only for the central link');
  const {handle, cid, data} = hci.queued[0];
  t.equal(handle, 65);
  t.equal(cid, 5, 'L2CAP signaling channel');
  t.equal(data.toString('hex'), '1201080018002800000090' + '01', 'conn param update request');
  hci.emit('aclDataPkt', 65, 5, Buffer.from('130106000000', 'hex'));
  hci.emit('disconnComplete', 65, 0x08);
  t.ok(logs.some(l => l.includes('accepted')), 'logs the response');
  t.ok(logs.some(l => l.includes('reason=0x08')), 'logs the disconnect reason');
  t.end();
});
