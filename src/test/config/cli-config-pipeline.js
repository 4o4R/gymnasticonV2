import test from '../support/tape.js';
import {mkdtempSync, writeFileSync, readFileSync, rmSync} from 'fs';
import {join} from 'path';
import {tmpdir} from 'os';
import {
  DEFAULT_CONFIG_PATH,
  buildAppOptions,
  buildRuntimeOptions,
  parseCliArgs,
  resolveConfigPath,
} from '../../app/cli.js';
import {ConfigManager, readConfigFile} from '../../config/index.js';
import {formatConfigReport} from '../../app/gymnasticon-app.js';

const discovery = {
  adapters: ['hci0'],
  bikeAdapter: 'hci0',
  serverAdapter: 'hci0',
  multiAdapter: false,
};
const silentLogger = {warn() {}, log() {}};

async function withConfig(contents, fn) {
  const dir = mkdtempSync(join(tmpdir(), 'gymnasticon-cli-'));
  const file = join(dir, 'gymnasticon.json');
  if (contents !== null) {
    writeFileSync(file, contents, 'utf8');
  }
  try {
    return await fn(file);
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
}

async function pipeline(args) {
  const {argv, providedOptions} = parseCliArgs(args);
  const configPath = resolveConfigPath({argv, providedOptions});
  const loaded = await readConfigFile(configPath);
  const configOverrides = loaded.source === 'file' ? loaded.config : {};
  const options = buildRuntimeOptions({
    argv,
    providedOptions,
    configOverrides,
    discovery,
    multiRoleInfo: {capable: false},
    logger: silentLogger,
  });
  return {options, argv, providedOptions, configPath, loaded};
}

async function withoutWarnings(fn) {
  const original = console.warn;
  console.warn = () => {};
  try {
    return await fn();
  } finally {
    console.warn = original;
  }
}

test('--config <file> is accepted and its JSON is applied to normalized options', async t => {
  await withConfig(JSON.stringify({bike: 'ic4', powerOffset: 4, bikeReceiveTimeout: 17}), async file => {
    const result = await pipeline(['--config', file, '--power-offset', '7']);
    t.equal(result.configPath, file, '--config selects the config file');
    t.equal(result.loaded.source, 'file', 'file is parsed');
    t.equal(result.options.bike, 'ic4', 'JSON bike applied');
    t.equal(result.options.bikeReceiveTimeout, 17, 'JSON timeout applied');
    t.equal(result.options.powerOffset, 7, 'explicit CLI flag overrides JSON');
    t.ok(result.providedOptions.has('powerOffset'), 'explicit CLI key recorded');
    t.ok(result.providedOptions.has('config'), 'legacy config flag recorded');
  });
  t.end();
});

test('--config-path works and explicit --config-path wins over --config', async t => {
  await withConfig(JSON.stringify({powerOffset: 1}), async fileA => {
    await withConfig(JSON.stringify({powerOffset: 2}), async fileB => {
      const pathOnly = await pipeline(['--config-path', fileB]);
      t.equal(pathOnly.configPath, fileB, '--config-path selects the file');
      t.equal(pathOnly.options.powerOffset, 2, 'config-path JSON applied');

      const both = await pipeline(['--config', fileA, '--config-path', fileB]);
      t.equal(both.configPath, fileB, 'explicit config-path wins when both are supplied');
      t.equal(both.options.powerOffset, 2, 'winning file values are applied');

      const legacyOnly = await pipeline(['--config', fileA]);
      t.equal(legacyOnly.configPath, fileA, 'legacy --config works alone');
      t.equal(legacyOnly.options.powerOffset, 1, 'legacy file values are applied');
    });
  });
  const {argv, providedOptions} = parseCliArgs(['--bike', 'bot']);
  t.equal(resolveConfigPath({argv, providedOptions}), DEFAULT_CONFIG_PATH, 'default path used when no flag supplied');
  t.end();
});

test('JSON antAuto false/true/undefined and CLI overrides resolve coherently', async t => {
  await withConfig(JSON.stringify({antAuto: false}), async file => {
    const disabled = await pipeline(['--config', file]);
    t.equal(disabled.options.antAuto, false, 'JSON antAuto false kept');
    t.equal(disabled.options.antEnabled, false, 'antAuto false disables ANT+');

    const kebab = await pipeline(['--config', file]);
    t.equal(kebab.options.antEnabled, false, 'baseline disabled');

    const cliAuto = await pipeline(['--config', file, '--ant-auto']);
    t.equal(cliAuto.options.antAuto, true, 'explicit CLI antAuto overrides JSON');
    t.equal(cliAuto.options.antEnabled, true, 'explicit CLI antAuto enables ANT+');

    const cliEnabled = await pipeline(['--config', file, '--ant-enabled']);
    t.equal(cliEnabled.options.antAuto, false, 'JSON antAuto remains false');
    t.equal(cliEnabled.options.antEnabled, true, 'explicit CLI ant-enabled enables ANT+');

    const cliNoAuto = await pipeline(['--config', file, '--no-ant-auto']);
    t.equal(cliNoAuto.options.antAuto, false, '--no-ant-auto keeps auto off');
    t.equal(cliNoAuto.options.antEnabled, false, '--no-ant-auto disables ANT+');
  });

  await withConfig(JSON.stringify({'ant-auto': false}), async file => {
    const kebab = await pipeline(['--config', file]);
    t.equal(kebab.options.antAuto, false, 'kebab ant-auto false kept');
    t.equal(kebab.options.antEnabled, false, 'kebab ant-auto false disables ANT+');
  });

  await withConfig(JSON.stringify({antAuto: true}), async file => {
    const enabled = await pipeline(['--config', file]);
    t.equal(enabled.options.antAuto, true, 'JSON antAuto true kept');
    t.equal(enabled.options.antEnabled, true, 'JSON antAuto true enables ANT+');
  });

  await withConfig('{}', async file => {
    const defaults = await pipeline(['--config', file]);
    t.equal(defaults.options.antAuto, true, 'undefined antAuto defaults on');
    t.equal(defaults.options.antEnabled, true, 'undefined antAuto lets auto enable ANT+');
  });

  await withConfig(JSON.stringify({antAuto: false, antEnabled: true}), async file => {
    const explicit = await pipeline(['--config', file]);
    t.equal(explicit.options.antAuto, false, 'antAuto false kept');
    t.equal(explicit.options.antEnabled, true, 'explicit antEnabled true wins');
  });

  await withConfig(JSON.stringify({antEnabled: false}), async file => {
    const off = await pipeline(['--config', file]);
    t.equal(off.options.antEnabled, false, 'explicit antEnabled false disables ANT+');

    const legacy = await pipeline(['--config', file, '--ant-plus']);
    t.equal(legacy.options.antEnabled, true, 'legacy --ant-plus overrides JSON antEnabled');
    t.ok(legacy.providedOptions.has('antEnabled'), 'normalized antEnabled marked explicit');
  });

  await withConfig(JSON.stringify({antEnabled: 'false'}), async file => {
    const invalid = await pipeline(['--config', file]);
    t.equal(invalid.options.antEnabled, false, 'quoted antEnabled falls back to default false, not ANT+ on');
    t.ok(invalid.loaded.invalidKeys.antEnabled, 'quoted antEnabled flagged invalid');
  });
  t.end();
});

test('malformed config files do not crash loading and fall back to usable options', async t => {
  const malformed = [
    ['invalid JSON', '{"powerOffset": 5', /invalid JSON/],
    ['null', 'null', /found null/],
    ['array', '[]', /found array/],
    ['empty', '   ', /empty/],
  ];
  for (const [name, contents, message] of malformed) {
    await withConfig(contents, async file => {
      const result = await pipeline(['--config', file]);
      t.equal(result.loaded.source, 'invalid', `${name}: source is invalid`);
      t.ok(result.loaded.warnings.some(w => message.test(w)), `${name}: clear warning emitted`);
      t.equal(result.options.powerOffset, 0, `${name}: default powerOffset usable`);
      t.equal(result.options.bikeReceiveTimeout, 10, `${name}: default timeout usable`);
      t.equal(result.options.bike, 'autodetect', `${name}: default bike usable`);

      const manager = new ConfigManager(file, {
        bike: 'autodetect',
        defaultBike: 'keiser',
        serverName: 'GymnasticonV2',
        bikeReceiveTimeout: 10,
        bikeDisconnectTimeout: 60,
        serverReconnectGrace: 60,
        powerScale: 1,
        powerOffset: 0,
      });
      const loaded = await withoutWarnings(() => manager.load());
      t.equal(manager.source, null, `${name}: ConfigManager does not claim file source`);
      t.ok(manager.loadError, `${name}: ConfigManager records error`);
      t.equal(loaded.bike, 'autodetect', `${name}: ConfigManager returns defaults`);
      t.ok(manager.warnings.length > 0, `${name}: ConfigManager keeps warnings`);
      t.equal(readFileSync(file, 'utf8'), contents, `${name}: broken file left untouched`);
    });
  }

  await withConfig('\uFEFF{"powerOffset": 3}', async file => {
    const result = await pipeline(['--config', file]);
    t.equal(result.loaded.source, 'file', 'BOM file parses');
    t.equal(result.options.powerOffset, 3, 'BOM file values applied');
    t.ok(result.loaded.warnings.some(w => /BOM/.test(w)), 'BOM stripped with warning');
  });

  await withConfig('{"powerOffset": 3,}', async file => {
    const result = await pipeline(['--config', file]);
    t.equal(result.loaded.source, 'file', 'trailing comma file parses');
    t.equal(result.options.powerOffset, 3, 'trailing comma file values applied');
    t.ok(result.loaded.warnings.some(w => /trailing comma/i.test(w)), 'trailing comma tolerated with warning');

    const manager = new ConfigManager(file, {bike: 'autodetect', serverName: 'GymnasticonV2'});
    const loaded = await withoutWarnings(() => manager.load());
    t.equal(manager.source, 'file', 'ConfigManager treats lenient parse as a file');
    t.equal(loaded.powerOffset, 3, 'ConfigManager applies leniently parsed value');
  });
  t.end();
});

test('invalid JSON value types warn and fall back per key through the pipeline', async t => {
  const badConfig = JSON.stringify({
    powerOffset: '5',
    bikeReceiveTimeout: '12',
    bikeDisconnectTimeout: '60',
    serverReconnectGrace: '30',
    antEnabled: 'false',
    bike: 'unknown-bike',
    heartRateSource: 'bogus',
    ic4Address: 'not-a-mac',
    speedFallback: {gearFactor: '3'},
  });
  await withConfig(badConfig, async file => {
    const result = await pipeline(['--config', file]);
    t.equal(result.options.powerOffset, 0, 'quoted powerOffset becomes numeric default 0');
    t.equal(typeof result.options.powerOffset, 'number', 'powerOffset stays a number');
    t.equal(result.options.bikeReceiveTimeout, 10, 'quoted receive timeout falls back to default 10');
    t.equal(result.options.bikeDisconnectTimeout, 60, 'quoted disconnect timeout falls back to default');
    t.equal(result.options.serverReconnectGrace, 60, 'quoted grace falls back to default');
    t.equal(result.options.antEnabled, false, 'quoted antEnabled does not leave ANT+ on');
    t.equal(result.options.bike, 'autodetect', 'unknown bike falls back safely');
    t.equal(result.options.heartRateSource, 'auto', 'unknown heartRateSource falls back');
    t.equal(result.options.ic4Address, undefined, 'invalid MAC is unset');
    t.equal(result.options.speedFallback.gearFactor, 3, 'invalid nested speedFallback falls back');
    for (const key of ['powerOffset', 'bikeReceiveTimeout', 'bikeDisconnectTimeout', 'serverReconnectGrace', 'antEnabled', 'bike', 'heartRateSource', 'ic4Address', 'speedFallback.gearFactor']) {
      t.ok(result.loaded.invalidKeys[key], `invalidKeys records ${key}`);
      t.ok(result.loaded.warnings.some(w => w.includes(key)), `warning mentions ${key}`);
    }

    const report = formatConfigReport({
      configPath: file,
      source: 'file',
      fileConfig: result.loaded.config,
      effectiveOptions: result.options,
      providedOptions: result.providedOptions,
      invalidKeys: result.loaded.invalidKeys,
    });
    t.ok(report.some(line => line.includes('powerOffset = 0') && line.includes('invalid value "5"')),
      'startup report flags the invalid value and default');
    t.ok(report.some(line => line.includes('speedFallback') && line.includes('invalid nested setting')),
      'startup report flags invalid nested speedFallback value');

    const cliOverride = await pipeline(['--config', file, '--power-offset', '2']);
    t.equal(cliOverride.options.powerOffset, 2, 'explicit valid CLI flag still overrides invalid JSON');
  });
  t.end();
});

test('speed CLI flags override JSON speedFallback across kebab/camel spellings', async t => {
  await withConfig(JSON.stringify({'speed-fallback': {'gear-factor': 4, 'circumference-m': 1.9, min: 1, max: 20}}), async file => {
    const withoutFlags = await pipeline(['--config', file]);
    t.deepEqual(withoutFlags.options.speedFallback, {gearFactor: 4, circumferenceM: 1.9, min: 1, max: 20},
      'kebab-case JSON speedFallback is normalized');

    const kebabFlags = await pipeline(['--config', file, '--speed-gear-factor', '2.5', '--speed-max', '18']);
    t.deepEqual(kebabFlags.options.speedFallback, {gearFactor: 2.5, circumferenceM: 1.9, min: 1, max: 18},
      '--speed-* flags override only their fields');
    t.ok(kebabFlags.providedOptions.has('speedFallback'), 'speedFallback marked explicit for App merge');
    t.equal(kebabFlags.options.speedGearFactor, undefined, 'raw speed flag removed from App options');

    const camelFlags = await pipeline(['--config', file, '--speedGearFactor', '2.7']);
    t.deepEqual(camelFlags.options.speedFallback, {gearFactor: 2.7, circumferenceM: 1.9, min: 1, max: 20},
      'camelCase CLI flag spelling works too');
  });

  await withConfig(JSON.stringify({speedFallback: {gearFactor: 4, circumferenceM: 1.9}}), async file => {
    const camelJson = await pipeline(['--config', file, '--speed-circumference', '1.7']);
    t.deepEqual(camelJson.options.speedFallback, {gearFactor: 4, circumferenceM: 1.7},
      'camelCase JSON speedFallback overridden by --speed-circumference');
  });

  await withConfig(JSON.stringify({'speed-gear-factor': 2.2}), async file => {
    const topLevel = await pipeline(['--config', file]);
    t.deepEqual(topLevel.options.speedFallback, {gearFactor: 2.2}, 'top-level kebab speed alias feeds speedFallback');
  });
  t.end();
});

test('mixed kebab-case and camelCase JSON covers every option group', async t => {
  const config = {
    bike: 'ic4',
    defaultBike: 'ftms',
    bikeConnectTimeout: 20,
    'bike-receive-timeout': 15,
    serverReconnectGrace: 0,
    powerScale: 0.9,
    'power-offset': -3,
    'ant-auto': false,
    'ant-hrm-enabled': false,
    antFeCEnabled: false,
    'ant-split-speed-cadence-enabled': false,
    'heart-rate-source': 'sensor',
    heartRateEnabled: true,
    'heart-rate-device': 'Polar',
    speedSensorEnabled: true,
    'sensor-connect-timeout': 4,
    bleMultiOutput: false,
    'ftms-idle-timeout': 0,
    ftmsConsoleSleep: 60,
    'keiser-equipment-id': 7,
    'ic4-address': 'aa:bb:cc:dd:ee:ff',
    'server-adapters': 'hci0',
    'bot-port': 4000,
    'power-smoothing': 0.5,
    healthCheckInterval: 6000,
    'connection-timeout': 12000,
    connectionRetries: 0,
    'connection-retry-delay': 0,
  };
  await withConfig(JSON.stringify(config), async file => {
    const {options, providedOptions, loaded} = await pipeline(['--config', file]);
    t.deepEqual(loaded.warnings, [], 'no warnings for valid mixed-spelling config');
    t.equal(options.bike, 'ic4');
    t.equal(options.defaultBike, 'ftms');
    t.equal(options.bikeConnectTimeout, 20);
    t.equal(options.bikeReceiveTimeout, 15);
    t.equal(options.serverReconnectGrace, 0);
    t.equal(options.powerScale, 0.9);
    t.equal(options.powerOffset, -3);
    t.equal(options.antAuto, false);
    t.equal(options.antEnabled, false);
    t.equal(options.antHrmEnabled, false);
    t.equal(options.antFeCEnabled, false);
    t.equal(options.antSplitSpeedCadenceEnabled, false);
    t.equal(options.heartRateSource, 'sensor');
    t.equal(options.heartRateEnabled, true);
    t.equal(options.heartRateDevice, 'Polar');
    t.equal(options.speedSensorEnabled, true);
    t.equal(options.sensorConnectTimeout, 4);
    t.equal(options.bleMultiOutput, false);
    t.equal(options.ftmsIdleTimeout, 0);
    t.equal(options.ftmsConsoleSleep, 60);
    t.equal(options.keiserEquipmentId, 7);
    t.equal(options.ic4Address, 'aa:bb:cc:dd:ee:ff');
    t.deepEqual(options.serverAdapters, ['hci0']);
    t.equal(options.botPort, 4000);
    t.equal(options.powerSmoothing, 0.5);
    t.equal(options.healthCheckInterval, 6000);
    t.equal(options.connectionTimeout, 12000);
    t.equal(options.connectionRetries, 0);
    t.equal(options.connectionRetryDelay, 0);

    const appOptions = buildAppOptions(options);
    t.notOk('_' in appOptions, 'positional args removed');
    t.notOk('$0' in appOptions, 'script name removed');
    t.notOk('config' in appOptions, 'config flag removed from App options');
    t.notOk(Object.keys(appOptions).some(key => key.includes('-')), 'kebab yargs duplicates removed');
    t.ok(providedOptions.has('config'), 'explicit flag tracking intact');
  });
  t.end();
});

test('adapter role metadata distinguishes CLI-derived output lists from explicit ones', async t => {
  const auto = await pipeline([]);
  t.deepEqual(auto.options.serverAdapters, ['hci0'], 'derived list is populated');
  t.equal(auto.options.serverAdaptersExplicit, false, 'derived list stays recomputable');

  const explicitFlag = await pipeline(['--server-adapters', 'hci0']);
  t.equal(explicitFlag.options.serverAdaptersExplicit, true, 'CLI list is explicit');

  await withConfig(JSON.stringify({serverAdapters: ['hci0']}), async file => {
    const fromConfig = await pipeline(['--config', file]);
    t.equal(fromConfig.options.serverAdaptersExplicit, true, 'config list is explicit');
  });
  t.end();
});

test('ConfigManager logs clear warnings for malformed and invalid settings', async t => {
  const defaults = {bike: 'autodetect', defaultBike: 'keiser', serverName: 'GymnasticonV2'};
  await withConfig('{"powerOffset": "5", "bike": "ic4"}', async file => {
    const manager = new ConfigManager(file, defaults);
    const logs = [];
    const original = console.warn;
    console.warn = (...args) => logs.push(args.join(' '));
    let loaded;
    try {
      loaded = await manager.load();
    } finally {
      console.warn = original;
    }
    t.equal(loaded.powerOffset, 0, 'invalid setting falls back');
    t.equal(loaded.bike, 'ic4', 'valid sibling preserved');
    t.ok(logs.some(line => line.includes('[gym-config]') && line.includes('powerOffset') && line.includes('finite number')),
      'logged warning names the invalid key and expected type');
  });

  await withConfig('{ broken json', async file => {
    const manager = new ConfigManager(file, defaults);
    const logs = [];
    const original = console.warn;
    console.warn = (...args) => logs.push(args.join(' '));
    let loaded;
    try {
      loaded = await manager.load();
    } finally {
      console.warn = original;
    }
    t.equal(loaded.bike, 'autodetect', 'malformed file falls back to defaults');
    t.ok(logs.some(line => line.includes('[gym-config]') && line.includes('could not be parsed')),
      'logged warning explains malformed file');
  });
  t.end();
});

test('startup config report shows effective antAuto value and CLI overrides', async t => {
  await withConfig(JSON.stringify({antAuto: false}), async file => {
    const effective = await pipeline(['--config', file]);
    const lines = formatConfigReport({
      configPath: file,
      source: effective.loaded.source,
      fileConfig: effective.loaded.config,
      effectiveOptions: effective.options,
      providedOptions: effective.providedOptions,
      invalidKeys: effective.loaded.invalidKeys,
    });
    t.ok(lines.includes('[gym-cli]   antAuto = false'), 'report shows antAuto false without a bogus override');
    t.notOk(lines.some(line => line.includes('-> using true')), 'report does not claim antAuto true was applied');

    const overridden = await pipeline(['--config', file, '--ant-auto']);
    const overrideLines = formatConfigReport({
      configPath: file,
      source: overridden.loaded.source,
      fileConfig: overridden.loaded.config,
      effectiveOptions: overridden.options,
      providedOptions: overridden.providedOptions,
    });
    t.ok(overrideLines.includes('[gym-cli]   antAuto = false  -> using true (command-line flag)'),
      'report shows explicit CLI override');
  });
  t.end();
});
