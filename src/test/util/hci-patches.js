import test from '../support/tape.js';
import {patchCompleteLocalName} from '../../util/hci-patches.js';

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
