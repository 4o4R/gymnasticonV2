import test from '../support/tape.js';
import {
  CscFeatureCharacteristic,
  DEFAULT_CSC_FEATURES,
} from '../../servers/ble/services/cycling-speed-and-cadence/characteristics/csc-feature.js';

test('CscFeatureCharacteristic defaults to the server actual wheel+crank support', t => {
  const feature = new CscFeatureCharacteristic();

  t.equal(feature.uuid, '2a5c', 'uses the standard CSC Feature UUID');
  t.deepEqual(feature.properties, ['read'], 'is a read-only characteristic');
  t.deepEqual([...feature.value], [0x03, 0x00], 'initial value advertises wheel and crank bits (0x0003)');
  t.deepEqual(feature.capabilities, {wheel: true, crank: true}, 'default capabilities match the feature bits');
  t.deepEqual(DEFAULT_CSC_FEATURES, {wheel: true, crank: true}, 'exports the default feature set');
  t.end();
});

test('CscFeatureCharacteristic encodes explicit capability combinations', t => {
  const wheelOnly = new CscFeatureCharacteristic({wheel: true, crank: false});
  const crankOnly = new CscFeatureCharacteristic({wheel: false, crank: true});
  const none = new CscFeatureCharacteristic({wheel: false, crank: false});

  t.deepEqual([...wheelOnly.value], [0x01, 0x00], 'wheel bit is bit 0');
  t.deepEqual([...crankOnly.value], [0x02, 0x00], 'crank bit is bit 1');
  t.deepEqual([...none.value], [0x00, 0x00], 'neither bit set');
  t.end();
});

test('CscFeatureCharacteristic updates feature bits in place and keeps a stable read value', t => {
  const feature = new CscFeatureCharacteristic({wheel: true, crank: true});
  const initial = feature.value;
  feature.updateCapabilities({wheel: false, crank: true});

  t.equal(feature.value.readUInt8(0), 0x02, 'drops the wheel bit');
  t.equal(feature.value.readUInt8(1), 0x00, 'second byte remains zero');
  t.equal(initial.readUInt8(0), 0x02, 'previously snapshotted buffer is mutated in place');
  t.deepEqual(feature.capabilities, {wheel: false, crank: true}, 'stores normalized capabilities');

  const current = feature.value;
  feature.updateCapabilities({wheel: false, crank: true});
  t.equal(feature.value, current, 'unchanged capabilities do not replace the buffer');
  t.end();
});
