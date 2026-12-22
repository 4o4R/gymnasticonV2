import test from '../support/tape.js';
import {
  DEFAULT_CONFIG_PATH,
  buildAppOptions,
  collectProvidedOptions,
  parseCliArgs,
  resolveConfigPath,
} from '../../app/cli.js';
import {resolveAntOptions} from '../../app/ant-options.js';
import {options as cliOptions} from '../../app/cli-options.js';
import {defaults} from '../../app/defaults.js';

test('collectProvidedOptions recognizes kebab, camel, --no- and =value spellings', t => {
  const provided = collectProvidedOptions([
    '--power-offset', '5',
    '--bikeReceiveTimeout=12',
    '--no-ant-auto',
    '--speed-gear-factor', '2.5',
    '--speedGearFactor=2.7',
    '--unknown-flag', 'x',
    '--',
    '--config', '/should/be/ignored',
  ], cliOptions);
  t.ok(provided.has('powerOffset'), 'kebab-case flag recorded');
  t.ok(provided.has('bikeReceiveTimeout'), 'camelCase flag with =value recorded');
  t.ok(provided.has('antAuto'), '--no-ant-auto maps to antAuto');
  t.ok(provided.has('speedGearFactor'), 'speed kebab flag recorded');
  t.ok(provided.has('speedGearFactor'), 'camel speed flag recorded');
  t.notOk(provided.has('unknownFlag'), 'unknown flag ignored');
  t.notOk(provided.has('config'), 'tokens after -- ignored');
  t.end();
});

test('parseCliArgs accepts both camelCase and kebab-case CLI spellings', t => {
  const kebab = parseCliArgs(['--speed-gear-factor', '2.5', '--no-ant-auto']);
  t.equal(kebab.argv.speedGearFactor, 2.5, 'kebab speed flag parsed');
  t.equal(kebab.argv.antAuto, false, '--no-ant-auto parsed false');
  t.ok(kebab.providedOptions.has('speedGearFactor'), 'kebab speed flag marked explicit');
  t.ok(kebab.providedOptions.has('antAuto'), '--no-ant-auto marked explicit');

  const camel = parseCliArgs(['--speedGearFactor', '2.7', '--powerOffset', '4']);
  t.equal(camel.argv.speedGearFactor, 2.7, 'camel speed flag parsed');
  t.equal(camel.argv.powerOffset, 4, 'camel option flag parsed');
  t.ok(camel.providedOptions.has('speedGearFactor'), 'camel speed flag marked explicit');
  t.ok(camel.providedOptions.has('powerOffset'), 'camel option flag marked explicit');
  t.equal(camel.argv.bike, defaults.bike, 'yargs default still present');
  t.end();
});

test('default-bike CLI choices exclude autodetect while bike accepts it', t => {
  t.ok(cliOptions.bike.choices.includes('autodetect'), 'primary bike mode keeps autodetect');
  t.notOk(cliOptions['default-bike'].choices.includes('autodetect'), 'fallback bike cannot recursively autodetect');
  t.ok(cliOptions['default-bike'].choices.includes(cliOptions['default-bike'].default), 'fallback default is a concrete profile');
  t.end();
});

test('App defaults leave antEnabled unset so antAuto remains authoritative', t => {
  t.equal(defaults.antEnabled, undefined, 'default antEnabled does not mask antAuto');
  t.equal(defaults.antAuto, true, 'ANT auto remains enabled by default');
  t.end();
});

test('resolveConfigPath prefers explicit flags over the yargs default', t => {
  t.equal(resolveConfigPath({argv: {configPath: '/etc/gymnasticon.json'}, providedOptions: new Set()}),
    '/etc/gymnasticon.json', 'default path used when nothing explicit');
  t.equal(resolveConfigPath({argv: {configPath: '/tmp/legacy.json', config: '/tmp/legacy.json'}, providedOptions: new Set(['config'])}),
    '/tmp/legacy.json', '--config beats the default config-path');
  t.equal(resolveConfigPath({argv: {configPath: '/tmp/new.json', config: ''}, providedOptions: new Set(['configPath'])}),
    '/tmp/new.json', '--config-path used when explicit');
  t.equal(resolveConfigPath({
    argv: {configPath: '/tmp/new.json', config: '/tmp/legacy.json'},
    providedOptions: new Set(['configPath', 'config']),
  }), '/tmp/new.json', 'explicit --config-path wins when both supplied');
  t.equal(resolveConfigPath({argv: {config: '/tmp/only.json'}}), '/tmp/only.json', 'config used when no configPath');
  t.equal(resolveConfigPath({argv: {}}), DEFAULT_CONFIG_PATH, 'falls back to default path');
  t.end();
});

test('resolveAntOptions ignores non-boolean values and preserves CLI precedence', t => {
  t.deepEqual(resolveAntOptions({antAuto: 'false'}), {antAuto: true, antEnabled: true, antEnabledExplicit: false},
    'non-boolean antAuto falls back to true');
  t.deepEqual(resolveAntOptions({antEnabled: 'false', antAuto: false}),
    {antAuto: false, antEnabled: false, antEnabledExplicit: false},
    'non-boolean antEnabled ignored; auto false disables');
  t.deepEqual(resolveAntOptions({antEnabled: false, antPlus: true, antAuto: true, providedOptions: new Set(['antPlus'])}),
    {antAuto: true, antEnabled: true, antEnabledExplicit: true},
    'legacy CLI --ant-plus overrides JSON antEnabled false');
  t.deepEqual(resolveAntOptions({antEnabled: true, antPlus: false, antAuto: false, providedOptions: new Set(['antEnabled', 'antPlus'])}),
    {antAuto: false, antEnabled: true, antEnabledExplicit: true},
    'explicit CLI antEnabled wins over antPlus');
  t.end();
});

test('buildAppOptions strips yargs internals, kebab duplicates and normalized raw flags', t => {
  const appOptions = buildAppOptions({
    _: [],
    '$0': 'cli.js',
    config: '/tmp/gymnasticon.json',
    configPath: '/tmp/gymnasticon.json',
    'config-path': '/tmp/gymnasticon.json',
    'bike-receive-timeout': 15,
    bikeReceiveTimeout: 15,
    antPlus: true,
    speedCircumference: 2.1,
    speedGearFactor: 3,
    speedMin: 0,
    speedMax: 25,
    speedFallback: {gearFactor: 4},
    bike: 'ic4',
  });
  t.notOk('_' in appOptions);
  t.notOk('$0' in appOptions);
  t.notOk('config' in appOptions);
  t.ok('configPath' in appOptions, 'configPath kept for GymnasticonApp');
  t.equal(appOptions.bikeReceiveTimeout, 15, 'camel option kept');
  t.notOk('bike-receive-timeout' in appOptions, 'kebab duplicate removed');
  t.notOk('antPlus' in appOptions, 'legacy antPlus removed');
  t.notOk('speedCircumference' in appOptions, 'raw speed flag removed');
  t.notOk('speedGearFactor' in appOptions, 'raw speed flag removed');
  t.notOk('speedMin' in appOptions, 'raw speed flag removed');
  t.notOk('speedMax' in appOptions, 'raw speed flag removed');
  t.deepEqual(appOptions.speedFallback, {gearFactor: 4}, 'normalized speedFallback kept');
  t.equal(appOptions.bike, 'ic4');
  t.end();
});
