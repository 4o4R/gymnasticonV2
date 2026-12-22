import test from '../support/tape.js';
import {
  HeartRateMeasurementCharacteristic,
  normalizeHeartRate,
} from '../../servers/ble/services/heart-rate/characteristics/heart-rate-measurement.js';

function capture(characteristic) {
  const values = [];
  characteristic.updateValueCallback = value => values.push(Buffer.from(value));
  return values;
}

test('HeartRateMeasurementCharacteristic encodes 8-bit heart rate without wrapping', t => {
  const characteristic = new HeartRateMeasurementCharacteristic();
  t.equal(characteristic.uuid, '2a37', 'uses the standard Heart Rate Measurement UUID');
  t.deepEqual(characteristic.properties, ['notify'], 'is a notify characteristic');

  const values = capture(characteristic);
  characteristic.updateHeartRate(150);
  characteristic.updateHeartRate(150.6);
  characteristic.updateHeartRate(88.2);
  characteristic.updateHeartRate(300);
  characteristic.updateHeartRate(255);
  characteristic.updateHeartRate(256);

  t.deepEqual(values[0], Buffer.from([0x00, 150]), 'encodes a normal heart rate');
  t.deepEqual(values[1], Buffer.from([0x00, 151]), 'rounds fractional heart rate');
  t.deepEqual(values[2], Buffer.from([0x00, 88]), 'matches ANT+ integer rounding');
  t.deepEqual(values[3], Buffer.from([0x00, 255]), 'clamps 300 to 255 instead of wrapping to 44');
  t.deepEqual(values[4], Buffer.from([0x00, 255]), 'keeps the uint8 maximum');
  t.deepEqual(values[5], Buffer.from([0x00, 255]), 'clamps values above 255');
  t.end();
});

test('HeartRateMeasurementCharacteristic reports invalid heart rates as not available', t => {
  const characteristic = new HeartRateMeasurementCharacteristic();
  const values = capture(characteristic);

  for (const invalid of [0, -5, NaN, Infinity, -Infinity, undefined, null, 'abc', {}]) {
    characteristic.updateHeartRate(invalid);
  }

  t.equal(values.length, 9, 'every call notifies so stale values clear');
  for (const value of values) {
    t.deepEqual(value, Buffer.from([0x00, 0x00]), 'invalid or zero heart rate encodes as 0');
  }
  t.equal(normalizeHeartRate(300), 255, 'helper clamps high values');
  t.equal(normalizeHeartRate(0), 0, 'helper maps zero to unavailable');
  t.end();
});

test('HeartRateMeasurementCharacteristic tolerates an absent subscriber callback', t => {
  const characteristic = new HeartRateMeasurementCharacteristic();
  t.doesNotThrow(() => characteristic.updateHeartRate(120), 'no update callback is safe');
  t.end();
});
