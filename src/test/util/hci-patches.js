import test from '../support/tape.js';
import {patchHciFilterSize, patchCompleteLocalName} from '../../util/hci-patches.js';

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
