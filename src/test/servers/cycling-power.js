import test from '../support/tape.js';
import {CyclingPowerMeasurementCharacteristic} from '../../servers/ble/services/cycling-power/characteristics/cycling-power-measurement.js';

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
