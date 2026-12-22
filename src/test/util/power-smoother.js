import test from '../support/tape.js';
import {PowerSmoother} from '../../util/power-smoother.js';
import {MetricsProcessor} from '../../util/metrics-processor.js';

test('PowerSmoother seeds from the first sample and applies the EWMA factor', t => {
  const smoother = new PowerSmoother(0.8);
  t.equal(smoother.smooth(100), 100, 'first sample is broadcast immediately');
  t.equal(smoother.smooth(200), 120, 'second sample applies 0.8 * previous + 0.2 * new');
  t.equal(smoother.smooth(200), 136, 'subsequent sample continues the EWMA');
  t.end();
});

test('PowerSmoother resets on zero and non-finite input', t => {
  const smoother = new PowerSmoother(0.8);
  smoother.smooth(200);
  t.equal(smoother.smooth(0), 0, 'zero is reported immediately');
  t.equal(smoother.smooth(100), 100, 'the next ride seeds from its real watts instead of fading from zero');
  t.equal(smoother.smooth(Number.NaN), 0, 'non-finite input resets to zero');
  t.equal(smoother.smooth(-50), 0, 'negative power is treated as a stop');
  t.end();
});

test('PowerSmoother factor 0 disables smoothing', t => {
  const smoother = new PowerSmoother(0);
  t.equal(smoother.smooth(100), 100);
  t.equal(smoother.smooth(200), 200, 'raw sample is returned');
  t.equal(smoother.smooth(0), 0);
  t.end();
});

test('MetricsProcessor preserves cadence/speed and resets the smoother', t => {
  const processor = new MetricsProcessor({smoothingFactor: 0.5});
  const first = processor.process({power: 100, cadence: 80, speed: 7.5});
  t.equal(first.power, 100, 'first power sample');
  t.equal(first.cadence, 80, 'cadence passed through');
  t.equal(first.speed, 7.5, 'speed passed through');
  const second = processor.process({power: 200, cadence: 90, speed: undefined});
  t.equal(second.power, 150, 'power is smoothed with the configured factor');
  t.equal(second.cadence, 90, 'cadence updates');
  t.equal(second.speed, undefined, 'missing speed stays undefined');
  processor.reset();
  t.equal(processor.process({power: 50}).power, 50, 'reset seeds from the next sample');
  t.end();
});
