import test from '../support/tape.js';
import {defaults} from '../../app/defaults.js';
import {parseConfigText, validateConfigValues} from '../../config/schema.js';

function validate(config) {
  return validateConfigValues(config);
}

test('parseConfigText tolerates a UTF-8 BOM and trailing commas', t => {
  const bom = parseConfigText('\uFEFF{"powerOffset": 5}');
  t.equal(bom.ok, true, 'BOM config parses');
  t.deepEqual(bom.value, {powerOffset: 5}, 'BOM is stripped before parsing');
  t.ok(bom.warnings.some(w => /BOM/.test(w)), 'BOM removal is noted');

  const trailing = parseConfigText('{"speedFallback": {"min": 1, "max": 10,}, "bike": "ic4",}');
  t.equal(trailing.ok, true, 'trailing comma config parses');
  t.deepEqual(trailing.value, {speedFallback: {min: 1, max: 10}, bike: 'ic4'}, 'values are intact');
  t.ok(trailing.warnings.some(w => /trailing comma/i.test(w)), 'trailing comma tolerance is noted');
  t.end();
});

test('parseConfigText rejects malformed JSON without throwing', t => {
  const invalid = parseConfigText('{"powerOffset": 5');
  t.equal(invalid.ok, false, 'truncated JSON is rejected');
  t.match(invalid.error, /invalid JSON/, 'error explains invalid JSON');

  const empty = parseConfigText('   \n');
  t.equal(empty.ok, false, 'empty file is rejected');
  t.match(empty.error, /empty/, 'error explains empty file');

  const nullValue = parseConfigText('null');
  t.equal(nullValue.ok, true, 'JSON null is parseable');
  t.equal(nullValue.value, null, 'null value is reported (caller rejects non-objects)');

  const commaInString = parseConfigText('{"serverName": "a,b,}",}');
  t.equal(commaInString.ok, true, 'comma inside a string is preserved');
  t.equal(commaInString.value.serverName, 'a,b,}', 'string content is unchanged');
  t.end();
});

test('validateConfigValues accepts partial configs without injecting defaults', t => {
  const result = validate({powerScale: 0.92});
  t.deepEqual(result.config, {powerScale: 0.92}, 'only provided valid settings remain');
  t.deepEqual(result.warnings, [], 'no warnings for valid partial config');
  t.deepEqual(result.invalidKeys, {}, 'no invalid keys recorded');
  t.end();
});

test('validateConfigValues normalizes kebab-case and camelCase spellings', t => {
  const result = validate({
    'power-offset': 5,
    'ant-auto': false,
    'bike-receive-timeout': 15,
    'heart-rate-source': 'sensor',
    'server-name': 'Mine',
  });
  t.deepEqual(result.config, {
    powerOffset: 5,
    antAuto: false,
    bikeReceiveTimeout: 15,
    heartRateSource: 'sensor',
    serverName: 'Mine',
  }, 'kebab-case keys become camelCase');
  t.deepEqual(result.warnings, [], 'valid spellings warn nothing');

  const camel = validate({powerOffset: 5, antAuto: false, bikeReceiveTimeout: 15, heartRateSource: 'sensor', serverName: 'Mine'});
  t.deepEqual(camel.config, result.config, 'both spellings produce the same config');

  const dup = validate({'power-offset': 5, powerOffset: 6});
  t.equal(dup.config.powerOffset, 6, 'last duplicate spelling wins');
  t.ok(dup.warnings.some(w => /Duplicate config key/.test(w)), 'duplicate spellings warn');
  t.end();
});

test('validateConfigValues rejects autodetect as the fallback defaultBike', t => {
  const invalid = validate({defaultBike: 'autodetect'});
  t.equal(invalid.config.defaultBike, defaults.defaultBike, 'nested autodetect fallback is replaced by the schema default');
  t.ok(invalid.invalidKeys.defaultBike, 'autodetect fallback is recorded as invalid');
  const valid = validate({defaultBike: 'ic4'});
  t.equal(valid.config.defaultBike, 'ic4', 'concrete fallback profiles remain valid');
  t.notOk(valid.invalidKeys.defaultBike, 'valid defaultBike has no error');
  t.end();
});

test('validateConfigValues rejects string numbers instead of coercing them', t => {
  const result = validate({
    powerOffset: '5',
    bikeReceiveTimeout: '12',
    bikeDisconnectTimeout: '60',
    serverReconnectGrace: '30',
    powerScale: '0.9',
  });
  t.equal(result.config.powerOffset, defaults.powerOffset, 'powerOffset falls back to number 0');
  t.equal(result.config.bikeReceiveTimeout, defaults.bikeReceiveTimeout, 'receive timeout falls back');
  t.equal(result.config.bikeDisconnectTimeout, defaults.bikeDisconnectTimeout, 'disconnect timeout falls back');
  t.equal(result.config.serverReconnectGrace, defaults.serverReconnectGrace, 'reconnect grace falls back');
  t.equal(result.config.powerScale, defaults.powerScale, 'powerScale falls back');
  t.equal(typeof result.config.powerOffset, 'number', 'powerOffset is never a string');
  t.equal(result.invalidKeys.powerOffset.value, '5', 'invalid original value is recorded');
  t.ok(result.warnings.some(w => /powerOffset/.test(w) && /finite number/.test(w)), 'warning names key and expected type');
  t.end();
});

test('validateConfigValues enforces timeout zero/positive semantics', t => {
  const zeroAllowed = validate({
    bikeReceiveTimeout: 0,
    bikeDisconnectTimeout: 0,
    serverReconnectGrace: 0,
    ftmsIdleTimeout: 0,
    ftmsConsoleSleep: 0,
    connectionRetryDelay: 0,
  });
  t.equal(zeroAllowed.config.bikeReceiveTimeout, 0, 'receive timeout 0 disables');
  t.equal(zeroAllowed.config.bikeDisconnectTimeout, 0, 'disconnect timeout 0 disables');
  t.equal(zeroAllowed.config.serverReconnectGrace, 0, 'grace 0 is accepted');
  t.equal(zeroAllowed.config.ftmsIdleTimeout, 0, 'FTMS idle timeout 0 disables');
  t.equal(zeroAllowed.config.ftmsConsoleSleep, 0, 'FTMS console sleep 0 accepted');
  t.equal(zeroAllowed.config.connectionRetryDelay, 0, 'retry delay 0 accepted');
  t.deepEqual(zeroAllowed.warnings, [], 'documented zero values do not warn');

  const positiveOnly = validate({
    bikeConnectTimeout: 0,
    sensorConnectTimeout: 0,
    connectionTimeout: 0,
    healthCheckInterval: 0,
    serverPingInterval: 0,
  });
  t.equal(positiveOnly.config.bikeConnectTimeout, defaults.bikeConnectTimeout, 'connect timeout 0 falls back');
  t.equal(positiveOnly.config.sensorConnectTimeout, defaults.sensorConnectTimeout, 'sensor connect timeout 0 falls back');
  t.equal(positiveOnly.config.connectionTimeout, defaults.connectionTimeout, 'connection timeout 0 falls back');
  t.equal(positiveOnly.config.healthCheckInterval, defaults.healthCheckInterval, 'health interval 0 falls back');
  t.equal(positiveOnly.config.serverPingInterval, defaults.serverPingInterval, 'ping interval 0 falls back');
  t.equal(Object.keys(positiveOnly.invalidKeys).length, 5, 'all positive-only zeroes are recorded invalid');

  const negative = validate({bikeReceiveTimeout: -1});
  t.equal(negative.config.bikeReceiveTimeout, defaults.bikeReceiveTimeout, 'negative timeout falls back');
  t.end();
});

test('validateConfigValues rejects quoted booleans and keeps real booleans', t => {
  const result = validate({
    antEnabled: 'false',
    antAuto: 'false',
    antHrmEnabled: 'false',
    heartRateEnabled: 'true',
    bleMultiOutput: 'false',
    speedSensorEnabled: false,
  });
  t.notOk('antEnabled' in result.config, 'invalid optional antEnabled is unset so antAuto applies');
  t.equal(result.config.antAuto, true, 'quoted antAuto falls back to default true');
  t.equal(result.config.antHrmEnabled, true, 'quoted antHrmEnabled falls back to default true');
  t.notOk('heartRateEnabled' in result.config, 'invalid optional boolean is unset');
  t.notOk('bleMultiOutput' in result.config, 'invalid optional boolean is unset');
  t.equal(result.config.speedSensorEnabled, false, 'real boolean is accepted');
  t.ok(result.invalidKeys.antEnabled, 'antEnabled invalid value recorded');
  t.ok(result.warnings.some(w => /antEnabled/.test(w) && /boolean/.test(w)), 'warning explains boolean expectation');
  t.end();
});

test('validateConfigValues validates enums and MAC-like addresses', t => {
  const result = validate({
    bike: 'not-a-bike',
    defaultBike: 'nope',
    heartRateSource: 'bogus',
    ic4Address: 'not-a-mac',
    keiserAddress: 'AA:BB:CC:DD:EE:FF',
    flywheelAddress: 'aa-bb-cc-dd-ee-ff',
    ftmsAddress: 'aabbccddeeff',
  });
  t.equal(result.config.bike, defaults.bike, 'unknown bike falls back safely');
  t.equal(result.config.defaultBike, defaults.defaultBike, 'unknown defaultBike falls back');
  t.equal(result.config.heartRateSource, defaults.heartRateSource, 'unknown heartRateSource falls back');
  t.notOk('ic4Address' in result.config, 'invalid MAC falls back to unset');
  t.equal(result.config.keiserAddress, 'AA:BB:CC:DD:EE:FF', 'colon MAC accepted');
  t.equal(result.config.flywheelAddress, 'aa-bb-cc-dd-ee-ff', 'dash MAC accepted');
  t.equal(result.config.ftmsAddress, 'aabbccddeeff', 'plain MAC accepted');
  t.ok(result.invalidKeys.bike, 'invalid bike recorded');
  t.ok(result.invalidKeys.ic4Address, 'invalid MAC recorded');
  t.ok(result.warnings.some(w => /heartRateSource/.test(w)), 'enum warning names key');

  const valid = validate({bike: 'ic4', defaultBike: 'ftms', heartRateSource: 'sensor'});
  t.deepEqual(valid.config, {bike: 'ic4', defaultBike: 'ftms', heartRateSource: 'sensor'}, 'valid enums kept');
  t.deepEqual(valid.warnings, [], 'valid enums warn nothing');
  t.end();
});

test('validateConfigValues enforces integer ranges for ports, IDs and retries', t => {
  const result = validate({
    keiserEquipmentId: 201,
    antDeviceId: 65536,
    botPort: 0,
    connectionRetries: -1,
    powerSmoothing: 1.5,
  });
  t.notOk('keiserEquipmentId' in result.config, 'equipment ID > 200 falls back to unset');
  t.equal(result.config.antDeviceId, defaults.antDeviceId, 'ANT device ID > 65535 falls back');
  t.equal(result.config.botPort, defaults.botPort, 'port 0 falls back');
  t.equal(result.config.connectionRetries, defaults.connectionRetries, 'negative retries fall back');
  t.equal(result.config.powerSmoothing, defaults.powerSmoothing, 'smoothing > 1 falls back');

  const quoted = validate({antDeviceId: '34567'});
  t.equal(quoted.config.antDeviceId, 34567, 'legacy quoted ANT+ device ID still works');
  t.deepEqual(quoted.warnings, [], 'valid quoted ANT+ device ID does not warn');
  const badQuoted = validate({antDeviceId: '34567x'});
  t.equal(badQuoted.config.antDeviceId, defaults.antDeviceId, 'non-numeric quoted ANT+ device ID falls back');
  t.ok(badQuoted.invalidKeys.antDeviceId, 'non-numeric quoted ANT+ device ID is recorded invalid');
  const wildcard = validate({antDeviceId: 0});
  t.equal(wildcard.config.antDeviceId, defaults.antDeviceId, 'ANT+ wildcard device ID 0 falls back');
  t.ok(wildcard.invalidKeys.antDeviceId, 'ANT+ wildcard device ID 0 is recorded invalid');

  const fractions = validate({keiserEquipmentId: 1.5, botPort: 3000.5, connectionRetries: 1.5, powerSmoothing: 0.5});
  t.notOk('keiserEquipmentId' in fractions.config, 'fractional equipment ID rejected');
  t.equal(fractions.config.botPort, defaults.botPort, 'fractional port rejected');
  t.equal(fractions.config.connectionRetries, defaults.connectionRetries, 'fractional retries rejected');
  t.equal(fractions.config.powerSmoothing, 0.5, 'fractional smoothing valid');
  t.end();
});

test('validateConfigValues validates speedFallback object, nested spellings and range', t => {
  const valid = validate({'speed-fallback': {'gear-factor': 4, 'circumference-m': 1.9, min: 1, max: 20}});
  t.deepEqual(valid.config.speedFallback, {gearFactor: 4, circumferenceM: 1.9, min: 1, max: 20},
    'speed-fallback kebab keys normalize');
  t.deepEqual(valid.warnings, [], 'valid speedFallback warns nothing');

  const invalidNested = validate({speedFallback: {gearFactor: '4', circumferenceM: 2.0, extra: 7}});
  t.equal(invalidNested.config.speedFallback.gearFactor, defaults.speedFallback.gearFactor, 'nested invalid falls back to default');
  t.equal(invalidNested.config.speedFallback.circumferenceM, 2.0, 'valid sibling kept');
  t.notOk('extra' in invalidNested.config.speedFallback, 'unknown nested key dropped');
  t.ok(invalidNested.invalidKeys['speedFallback.gearFactor'], 'nested invalid recorded');
  t.ok(invalidNested.warnings.some(w => /extra/.test(w)), 'unknown nested key warned');

  const notObject = validate({speedFallback: 'fast'});
  t.deepEqual(notObject.config.speedFallback, defaults.speedFallback, 'non-object speedFallback falls back to defaults');
  t.ok(notObject.invalidKeys.speedFallback, 'non-object recorded invalid');

  const inverted = validate({speedFallback: {min: 30, max: 5}});
  t.equal(inverted.config.speedFallback.min, defaults.speedFallback.min, 'min>max resets min');
  t.equal(inverted.config.speedFallback.max, defaults.speedFallback.max, 'min>max resets max');
  t.ok(inverted.warnings.some(w => /greater than max/.test(w)), 'min>max warns');
  t.end();
});

test('validateConfigValues accepts top-level speed aliases and applies them to speedFallback', t => {
  const result = validate({'speed-gear-factor': 2.5, speedCircumference: 1.8});
  t.equal(result.config.speedGearFactor, 2.5, 'top-level alias kept');
  t.equal(result.config.speedCircumference, 1.8, 'camel top-level alias kept');
  t.deepEqual(result.config.speedFallback, {gearFactor: 2.5, circumferenceM: 1.8}, 'aliases populate speedFallback');
  t.deepEqual(result.warnings, [], 'valid aliases warn nothing');

  const invalid = validate({'speed-gear-factor': '2.5'});
  t.equal(invalid.config.speedGearFactor, defaults.speedFallback.gearFactor, 'invalid alias falls back');
  t.ok(invalid.invalidKeys.speedGearFactor, 'invalid alias recorded');
  t.end();
});

test('validateConfigValues accepts serverAdapters lists and rejects wrong types', t => {
  const stringList = validate({serverAdapters: 'hci0,hci1'});
  t.equal(stringList.config.serverAdapters, 'hci0,hci1', 'comma-separated string accepted');

  const arrayList = validate({serverAdapters: ['hci0', 'hci1']});
  t.deepEqual(arrayList.config.serverAdapters, ['hci0', 'hci1'], 'array accepted');

  const badArray = validate({serverAdapters: ['hci0', 5]});
  t.notOk('serverAdapters' in badArray.config, 'array with non-string rejected to unset');
  t.ok(badArray.invalidKeys.serverAdapters, 'bad array recorded invalid');

  const badNumber = validate({serverAdapters: 5});
  t.notOk('serverAdapters' in badNumber.config, 'number rejected');
  t.end();
});

test('validateConfigValues drops unknown keys with a warning and preserves comments', t => {
  const result = validate({_comment: 'keep me', powerOffset: 2, futureOption: {a: 1}, 'my-typo': true});
  t.equal(result.config._comment, 'keep me', 'comment key preserved');
  t.equal(result.config.powerOffset, 2, 'known key kept');
  t.notOk('futureOption' in result.config, 'unknown key dropped');
  t.notOk('myTypo' in result.config, 'unknown kebab key dropped');
  t.ok(result.warnings.some(w => /Unknown config key/.test(w) && /futureOption/.test(w)), 'unknown keys warned');
  t.end();
});

test('validateConfigValues rejects non-object input safely', t => {
  const result = validate(null);
  t.deepEqual(result.config, {}, 'null config yields empty object');
  t.ok(result.warnings.some(w => /JSON object/.test(w)), 'warning explains object requirement');
  t.end();
});
