import test from '../support/tape.js';
import {resolveSpeedFallbackOptions} from '../../app/speed-options.js';

test('resolveSpeedFallbackOptions ignores defaults when no speed flag was passed', t => {
  const provided = new Set();
  const result = resolveSpeedFallbackOptions({
    providedOptions: provided,
    values: {speedGearFactor: 3, speedCircumference: 2.1},
    configFallback: {gearFactor: 4},
    markProvided: key => provided.add(key),
  });
  t.equal(result.explicit, false, 'nothing explicit');
  t.equal(result.speedFallback, undefined, 'JSON/default fallback stays in charge');
  t.notOk(provided.has('speedFallback'), 'no override marker is added');
  t.end();
});

test('resolveSpeedFallbackOptions merges explicit flags over JSON fallback', t => {
  const provided = new Set(['speedGearFactor']);
  const result = resolveSpeedFallbackOptions({
    providedOptions: provided,
    values: {speedGearFactor: 2.5, speedCircumference: 2.1, speedMin: 0, speedMax: 25},
    configFallback: {gearFactor: 4, circumferenceM: 2.2, max: 20},
    markProvided: key => provided.add(key),
  });
  t.equal(result.explicit, true, 'explicit override detected');
  t.equal(provided.has('speedFallback'), true, 'nested key marked explicit');
  t.deepEqual(result.speedFallback, {gearFactor: 2.5, circumferenceM: 2.2, max: 20},
    'only the explicitly passed flag overrides the JSON value');
  t.end();
});

test('resolveSpeedFallbackOptions accepts multiple explicit flags', t => {
  const provided = new Set(['speedMin', 'speedMax']);
  const result = resolveSpeedFallbackOptions({
    providedOptions: provided,
    values: {speedMin: 1, speedMax: 12},
    markProvided: key => provided.add(key),
  });
  t.deepEqual(result.speedFallback, {min: 1, max: 12}, 'both flags are merged');
  t.end();
});
