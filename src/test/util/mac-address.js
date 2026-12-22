import test from '../support/tape.js';
import {macAddress, tryMacAddress} from '../../util/mac-address.js';

test('macAddress() accepts valid inputs', t => {
  t.plan(4);
  const expected = 'aa:bb:cc:01:02:03'
  const cases = [
    ['aA:bB:cC:01:02:03', 'colon delimited string'],
    ['aA-bB-cC-01-02-03', 'hyphen delimited string'],
    ['aAbBcC010203', 'string without delimiter'],
    [Buffer.from('aabbcc010203', 'hex'), 'buffer'],
  ];
  for (let [input, message] of cases) {
    t.equal(macAddress(input), expected, message);
  }
});

test('macAddress() rejects invalid inputs', t => {
  t.plan(6);
  const expected = /is not a valid MAC address/;
  const cases = [
    ['aZ:bB:cC:01:02:03', 'non-hex digits'],
    ['aA!bB!cC!01!02!03', 'invalid delimiter'],
    ['bB:cC:01:02:03', 'too short string'],
    ['aA:bB:cC:01:02:03:04', 'too long string'],
    [Buffer.from('aabbcc0102', 'hex'), 'too short buffer'],
    [Buffer.from('aabbcc01020304', 'hex'), 'too long buffer'],
  ]
  for (let [input, message] of cases) {
    t.throws(() => macAddress(input), expected, message);
  }
});

test('tryMacAddress() returns null instead of throwing for unusable BLE addresses', t => {
  t.equal(tryMacAddress('AA:BB:CC:DD:EE:FF'), 'aa:bb:cc:dd:ee:ff', 'normalizes valid addresses');
  t.equal(tryMacAddress('unknown'), null, 'BlueZ unknown address is rejected safely');
  t.equal(tryMacAddress('00:00:00:00:00:00'), '00:00:00:00:00:00', 'zero MAC remains a valid syntactic MAC');
  t.equal(tryMacAddress(undefined), null, 'undefined is safe');
  t.equal(tryMacAddress(null), null, 'null is safe');
  t.equal(tryMacAddress(''), null, 'empty string is safe');
  t.end();
});
