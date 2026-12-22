import test from '../support/tape.js';
import {CyclingPowerMeasurementCharacteristic} from '../../servers/ble/services/cycling-power/characteristics/cycling-power-measurement.js';

test('CyclingPowerMeasurementCharacteristic encodes crank revolution data per CPS flags', t => {
  const characteristic = new CyclingPowerMeasurementCharacteristic();
  const values = [];
  characteristic.updateValueCallback = buffer => values.push(Buffer.from(buffer));

  characteristic.updateMeasurement({power: 250, crank: {revolutions: 70000, timestamp: 1.5}});
  const withCrank = values[0];
  t.equal(withCrank.length, 8, 'flags + power + crank revs + crank time');
  t.equal(withCrank.readUInt16LE(0), 0x0000 | (1 << 5), 'crank data present flag');
  t.equal(withCrank.readInt16LE(2), 250, 'power');
  t.equal(withCrank.readUInt16LE(4), 70000 & 0xffff, 'revolutions wrap to 16 bits');
  t.equal(withCrank.readUInt16LE(6), 1.5 * 1024, 'timestamp is in 1/1024 second units');

  characteristic.updateMeasurement({power: 250});
  const withoutCrank = values[1];
  t.equal(withoutCrank.length, 4, 'power-only payload');
  t.equal(withoutCrank.readUInt16LE(0), 0, 'crank flag clear');
  t.end();
});

test('CyclingPowerMeasurementCharacteristic clamps power to the 16-bit signed range', t => {
  const characteristic = new CyclingPowerMeasurementCharacteristic();
  const values = [];
  characteristic.updateValueCallback = buffer => values.push(Buffer.from(buffer));

  t.doesNotThrow(() => characteristic.updateMeasurement({power: 70000}), 'large power does not throw');
  t.equal(values[0].readInt16LE(2), 32767, 'upper clamp');
  characteristic.updateMeasurement({power: -40000});
  t.equal(values[1].readInt16LE(2), -32768, 'lower clamp');
  characteristic.updateMeasurement({power: NaN});
  t.equal(values[2].readInt16LE(2), 0, 'non-finite power becomes zero');
  t.end();
});
