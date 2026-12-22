// ─────────────────────────────────────────────────────────────────────────────
// File: src/config/schema.js
// Runtime validation for values read from gymnasticon.json.
//
// JSON has no types of its own beyond string/number/boolean/object, and these
// values bypass yargs entirely. Keep validation strict: strings are never
// coerced to numbers or booleans (the legacy quoted antDeviceId spelling is
// the one compatibility exception). An invalid setting is reported clearly and
// replaced with its documented default, so one typo cannot disable timers,
// concatenate a power offset, or silently turn ANT+ on.
//
// Unknown keys (other than `_comment` style keys, which are kept for backward
// compatibility) are warned about and dropped so a stale or mistyped key can
// never reach the runtime as an arbitrary option.
// ─────────────────────────────────────────────────────────────────────────────

import {defaults} from '../app/defaults.js';

export const BIKE_TYPES = Object.freeze([
  'flywheel',
  'peloton',
  'ic4',
  'ic5',
  'ic8',
  'ftms',
  'keiser',
  'bot',
  'autodetect',
]);

export const DEFAULT_BIKE_TYPES = Object.freeze(BIKE_TYPES.filter(type => type !== 'autodetect'));

const HEART_RATE_SOURCES = Object.freeze(['auto', 'bike', 'sensor']);

// Same shape accepted by src/util/mac-address.js (colon, dash or no delimiter).
const MAC_PATTERN = /^([\da-f]{2}[:-]?){5}[\da-f]{2}$/i;

const positive = {type: 'number', minExclusive: 0};
const nonNegative = {type: 'number', min: 0};
const nonEmptyString = {type: 'string', nonEmpty: true};
const boolean = {type: 'boolean'};
const address = {type: 'address'};
const integerIn = (min, max, options = {}) => ({type: 'number', integer: true, min, max, ...options});

const SPEED_FIELD_DESCRIPTORS = Object.freeze({
  circumferenceM: {...positive, defaultValue: defaults.speedFallback.circumferenceM},
  gearFactor: {...positive, defaultValue: defaults.speedFallback.gearFactor},
  min: {...nonNegative, defaultValue: defaults.speedFallback.min},
  max: {...positive, defaultValue: defaults.speedFallback.max},
});

const SPEED_TOP_LEVEL_ALIASES = Object.freeze({
  speedCircumference: {field: 'circumferenceM', defaultValue: defaults.speedFallback.circumferenceM},
  speedGearFactor: {field: 'gearFactor', defaultValue: defaults.speedFallback.gearFactor},
  speedMin: {field: 'min', defaultValue: defaults.speedFallback.min},
  speedMax: {field: 'max', defaultValue: defaults.speedFallback.max},
});

export const CONFIG_SCHEMA = Object.freeze({
  bike: {type: 'enum', values: BIKE_TYPES, defaultValue: defaults.bike},
  defaultBike: {type: 'enum', values: DEFAULT_BIKE_TYPES, defaultValue: defaults.defaultBike},
  bikeConnectTimeout: {...positive, defaultValue: defaults.bikeConnectTimeout},
  bikeReceiveTimeout: {...nonNegative, defaultValue: defaults.bikeReceiveTimeout},
  bikeDisconnectTimeout: {...nonNegative, defaultValue: defaults.bikeDisconnectTimeout},
  serverReconnectGrace: {...nonNegative, defaultValue: defaults.serverReconnectGrace},
  bikeAdapter: {...nonEmptyString, defaultValue: defaults.bikeAdapter},

  flywheelAddress: {...address, defaultValue: defaults.flywheelAddress},
  flywheelName: {...nonEmptyString, defaultValue: defaults.flywheelName},
  keiserAddress: {...address, defaultValue: defaults.keiserAddress},
  keiserEquipmentId: {...integerIn(0, 200), defaultValue: defaults.keiserEquipmentId},
  ic4Address: {...address, defaultValue: defaults.ic4Address},
  ic5Address: {...address, defaultValue: defaults.ic5Address},
  ic8Address: {...address, defaultValue: defaults.ic8Address},
  ftmsAddress: {...address, defaultValue: defaults.ftmsAddress},
  ftmsIdleTimeout: {...nonNegative, defaultValue: defaults.ftmsIdleTimeout},
  ftmsConsoleSleep: {...nonNegative, defaultValue: defaults.ftmsConsoleSleep},
  pelotonPath: {...nonEmptyString, defaultValue: defaults.pelotonPath},

  botPower: {...nonNegative, defaultValue: defaults.botPower},
  botCadence: {...nonNegative, defaultValue: defaults.botCadence},
  botHost: {...nonEmptyString, defaultValue: defaults.botHost},
  botPort: {...integerIn(1, 65535), defaultValue: defaults.botPort},

  serverAdapter: {...nonEmptyString, defaultValue: defaults.serverAdapter},
  serverAdapters: {type: 'stringList', defaultValue: undefined},
  bleMultiOutput: {...boolean, defaultValue: defaults.bleMultiOutput},
  serverName: {...nonEmptyString, defaultValue: defaults.serverName},
  serverPingInterval: {...positive, defaultValue: defaults.serverPingInterval},

  // Older configs stored the ANT+ ID as a quoted decimal string; keep accepting
  // that spelling while still rejecting non-numeric or out-of-range values.
  // ANT+ device number 0 is the wildcard and cannot be transmitted as an ID.
  antDeviceId: {...integerIn(1, 65535, {coerceNumericString: true}), defaultValue: defaults.antDeviceId},
  antAuto: {...boolean, defaultValue: defaults.antAuto},
  antPlus: {...boolean, defaultValue: undefined},
  antEnabled: {...boolean, defaultValue: defaults.antEnabled},
  antHrmEnabled: {...boolean, defaultValue: defaults.antHrmEnabled},
  antFeCEnabled: {...boolean, defaultValue: defaults.antFeCEnabled},
  antSplitSpeedCadenceEnabled: {...boolean, defaultValue: defaults.antSplitSpeedCadenceEnabled},

  powerScale: {...positive, defaultValue: defaults.powerScale},
  powerOffset: {type: 'number', defaultValue: defaults.powerOffset},

  speedFallback: {type: 'speedFallback', defaultValue: defaults.speedFallback},
  speedCircumference: {...positive, defaultValue: defaults.speedFallback.circumferenceM},
  speedGearFactor: {...positive, defaultValue: defaults.speedFallback.gearFactor},
  speedMin: {...nonNegative, defaultValue: defaults.speedFallback.min},
  speedMax: {...positive, defaultValue: defaults.speedFallback.max},

  heartRateDevice: {...nonEmptyString, defaultValue: defaults.heartRateDevice},
  heartRateAdapter: {...nonEmptyString, defaultValue: defaults.heartRateAdapter},
  heartRateEnabled: {...boolean, defaultValue: defaults.heartRateEnabled},
  heartRateSource: {type: 'enum', values: HEART_RATE_SOURCES, defaultValue: defaults.heartRateSource},

  speedSensorEnabled: {...boolean, defaultValue: defaults.speedSensorEnabled},
  speedSensorName: {...nonEmptyString, defaultValue: defaults.speedSensorName},
  cadenceSensorEnabled: {...boolean, defaultValue: defaults.cadenceSensorEnabled},
  cadenceSensorName: {...nonEmptyString, defaultValue: defaults.cadenceSensorName},
  sensorConnectTimeout: {...positive, defaultValue: defaults.sensorConnectTimeout},

  powerSmoothing: {type: 'number', min: 0, max: 1, defaultValue: defaults.powerSmoothing},
  healthCheckInterval: {...positive, defaultValue: defaults.healthCheckInterval},
  connectionTimeout: {...positive, defaultValue: defaults.connectionTimeout},
  connectionRetries: {...integerIn(0, Number.MAX_SAFE_INTEGER), defaultValue: defaults.connectionRetries},
  connectionRetryDelay: {...nonNegative, defaultValue: defaults.connectionRetryDelay},
});

export function toCamelCaseKey(key) {
  return key.replace(/-([a-z])/g, (_match, letter) => letter.toUpperCase());
}

export function normalizeConfigKeys(config = {}) {
  const normalized = {};
  if (!config || typeof config !== 'object') {
    return normalized;
  }
  for (const [key, value] of Object.entries(config)) {
    normalized[toCamelCaseKey(key)] = value;
  }
  return normalized;
}

function describeValue(value) {
  if (value === undefined) {
    return 'undefined';
  }
  try {
    const text = JSON.stringify(value);
    if (text === undefined) {
      return String(value);
    }
    return text.length > 80 ? `${text.slice(0, 77)}...` : text;
  } catch (_error) {
    return String(value);
  }
}

function fail(reason, value) {
  return {ok: false, reason, value};
}

function validateStringList(value) {
  if (typeof value === 'string') {
    if (!value.trim()) {
      return fail('non-empty string or array of adapter names', value);
    }
    return {ok: true, value};
  }
  if (Array.isArray(value)) {
    if (!value.every(item => typeof item === 'string' && item.trim())) {
      return fail('array of non-empty adapter name strings', value);
    }
    return {ok: true, value};
  }
  return fail('non-empty string or array of adapter names', value);
}

function validateValue(descriptor, value) {
  switch (descriptor.type) {
    case 'boolean':
      return typeof value === 'boolean' ? {ok: true, value} : fail('boolean', value);
    case 'number': {
      let candidate = value;
      if (descriptor.coerceNumericString && typeof value === 'string') {
        const trimmed = value.trim();
        if (/^[+-]?\d+$/.test(trimmed)) {
          candidate = Number(trimmed);
        }
      }
      if (typeof candidate !== 'number' || !Number.isFinite(candidate)) {
        return fail('finite number', value);
      }
      if (descriptor.integer && !Number.isInteger(candidate)) {
        return fail('integer', value);
      }
      if (descriptor.minExclusive !== undefined && !(candidate > descriptor.minExclusive)) {
        return fail(`number greater than ${descriptor.minExclusive}`, value);
      }
      if (descriptor.min !== undefined && candidate < descriptor.min) {
        return fail(`number >= ${descriptor.min}`, value);
      }
      if (descriptor.max !== undefined && candidate > descriptor.max) {
        return fail(`number <= ${descriptor.max}`, value);
      }
      return {ok: true, value: candidate};
    }
    case 'string':
      if (typeof value !== 'string') {
        return fail('string', value);
      }
      if (descriptor.nonEmpty && !value.trim()) {
        return fail('non-empty string', value);
      }
      return {ok: true, value};
    case 'enum':
      if (typeof value !== 'string' || !descriptor.values.includes(value)) {
        return fail(`one of ${descriptor.values.map(item => JSON.stringify(item)).join(', ')}`, value);
      }
      return {ok: true, value};
    case 'address':
      if (typeof value !== 'string' || !MAC_PATTERN.test(value)) {
        return fail('MAC address string such as aa:bb:cc:dd:ee:ff', value);
      }
      return {ok: true, value};
    case 'stringList':
      return validateStringList(value);
    default:
      return fail(`supported type ${descriptor.type}`, value);
  }
}

function cloneDefault(value) {
  if (value && typeof value === 'object') {
    return JSON.parse(JSON.stringify(value));
  }
  return value;
}

function recordInvalid({key, value, reason, defaultValue, warnings, invalidKeys}) {
  warnings.push(`Invalid value for config key "${key}": expected ${reason}, got ${describeValue(value)}; using ${defaultValue === undefined ? 'default (unset)' : describeValue(defaultValue)}.`);
  invalidKeys[key] = {value, reason, fallback: defaultValue};
}

function validateSpeedFallback(raw, warnings, invalidKeys) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    recordInvalid({
      key: 'speedFallback',
      value: raw,
      reason: 'object with circumferenceM/gearFactor/min/max numbers',
      defaultValue: defaults.speedFallback,
      warnings,
      invalidKeys,
    });
    return {...defaults.speedFallback};
  }
  const result = {};
  const nested = {};
  for (const [rawKey, value] of Object.entries(raw)) {
    const key = toCamelCaseKey(rawKey);
    if (Object.prototype.hasOwnProperty.call(nested, key)) {
      warnings.push(`Duplicate key in speedFallback: "${rawKey}" overwrites an earlier spelling of "${key}".`);
    }
    nested[key] = value;
  }
  for (const [key, value] of Object.entries(nested)) {
    const descriptor = SPEED_FIELD_DESCRIPTORS[key];
    if (!descriptor) {
      warnings.push(`Unknown key in speedFallback "${key}" ignored.`);
      continue;
    }
    const validation = validateValue(descriptor, value);
    if (validation.ok) {
      result[key] = validation.value;
    } else {
      const invalidPath = `speedFallback.${key}`;
      recordInvalid({
        key: invalidPath,
        value,
        reason: validation.reason,
        defaultValue: descriptor.defaultValue,
        warnings,
        invalidKeys,
      });
      result[key] = descriptor.defaultValue;
    }
  }
  return result;
}

/**
 * Validate a parsed JSON object (before camelCase normalization) and return a
 * normalized object containing only known settings. Invalid values fall back
 * to their documented defaults per key.
 */
export function validateConfigValues(rawConfig, {warnings = [], invalidKeys = {}} = {}) {
  const result = {};
  const unknownKeys = [];
  const normalized = {};
  const normalizedDisplay = {};

  if (!rawConfig || typeof rawConfig !== 'object' || Array.isArray(rawConfig)) {
    warnings.push('Configuration must be a JSON object; using defaults.');
    return {config: result, warnings, invalidKeys};
  }

  for (const [rawKey, value] of Object.entries(rawConfig)) {
    const key = toCamelCaseKey(rawKey);
    if (Object.prototype.hasOwnProperty.call(normalized, key)) {
      warnings.push(`Duplicate config key "${rawKey}" overwrites an earlier spelling of "${key}".`);
    }
    normalized[key] = value;
    normalizedDisplay[key] = rawKey;
  }

  const speedOverrides = {};
  for (const [key, value] of Object.entries(normalized)) {
    if (key.startsWith('_')) {
      result[key] = value; // comment keys are preserved for the startup report.
      continue;
    }
    if (key === 'speedFallback' || Object.prototype.hasOwnProperty.call(SPEED_TOP_LEVEL_ALIASES, key)) {
      continue; // validated together below so CLI aliases and the object stay consistent.
    }
    const descriptor = CONFIG_SCHEMA[key];
    if (!descriptor) {
      unknownKeys.push(normalizedDisplay[key] || key);
      continue;
    }
    const validation = validateValue(descriptor, value);
    if (validation.ok) {
      result[key] = validation.value;
    } else {
      recordInvalid({
        key,
        value,
        reason: validation.reason,
        defaultValue: descriptor.defaultValue,
        warnings,
        invalidKeys,
      });
      if (descriptor.defaultValue !== undefined) {
        result[key] = cloneDefault(descriptor.defaultValue);
      }
    }
  }

  for (const [key, alias] of Object.entries(SPEED_TOP_LEVEL_ALIASES)) {
    if (!Object.prototype.hasOwnProperty.call(normalized, key)) {
      continue;
    }
    const value = normalized[key];
    const descriptor = CONFIG_SCHEMA[key];
    const validation = validateValue(descriptor, value);
    if (validation.ok) {
      result[key] = validation.value;
      speedOverrides[alias.field] = validation.value;
    } else {
      recordInvalid({
        key,
        value,
        reason: validation.reason,
        defaultValue: alias.defaultValue,
        warnings,
        invalidKeys,
      });
      result[key] = alias.defaultValue;
    }
  }

  let speedFallback;
  const hasSpeedFallback = Object.prototype.hasOwnProperty.call(normalized, 'speedFallback');
  if (hasSpeedFallback) {
    speedFallback = validateSpeedFallback(normalized.speedFallback, warnings, invalidKeys);
  }
  if (hasSpeedFallback || Object.keys(speedOverrides).length) {
    speedFallback = {...(speedFallback || {}), ...speedOverrides};
    const effectiveMin = speedFallback.min !== undefined ? speedFallback.min : defaults.speedFallback.min;
    const effectiveMax = speedFallback.max !== undefined ? speedFallback.max : defaults.speedFallback.max;
    if (effectiveMin > effectiveMax) {
      warnings.push(`Invalid speedFallback range: min (${effectiveMin}) is greater than max (${effectiveMax}); using default min ${defaults.speedFallback.min} and max ${defaults.speedFallback.max}.`);
      invalidKeys['speedFallback.min'] = {value: effectiveMin, reason: 'min <= max', fallback: defaults.speedFallback.min};
      invalidKeys['speedFallback.max'] = {value: effectiveMax, reason: 'min <= max', fallback: defaults.speedFallback.max};
      speedFallback = {
        ...speedFallback,
        min: defaults.speedFallback.min,
        max: defaults.speedFallback.max,
      };
    }
    result.speedFallback = speedFallback;
  }

  if (unknownKeys.length) {
    warnings.push(`Unknown config key(s) ignored: ${unknownKeys.join(', ')}.`);
  }

  return {config: result, warnings, invalidKeys};
}

function stripTrailingCommas(text) {
  let output = '';
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      output += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      output += ch;
      continue;
    }
    if (ch === ',') {
      let next = i + 1;
      while (next < text.length && /\s/.test(text[next])) {
        next++;
      }
      if (text[next] === '}' || text[next] === ']') {
        continue; // drop the trailing comma
      }
    }
    output += ch;
  }
  return output;
}

/**
 * Parse JSON config text tolerantly: strip a UTF-8 BOM and accept trailing
 * commas, while reporting invalid JSON instead of throwing.
 */
export function parseConfigText(raw) {
  const warnings = [];
  if (typeof raw !== 'string') {
    return {ok: false, value: undefined, warnings, error: 'configuration content is not text'};
  }
  let text = raw;
  if (text.charCodeAt(0) === 0xFEFF) {
    text = text.slice(1);
    warnings.push('stripped UTF-8 BOM from configuration file');
  } else if (text.startsWith('\uFEFF')) {
    text = text.slice(1);
    warnings.push('stripped UTF-8 BOM from configuration file');
  }
  if (!text.trim()) {
    return {ok: false, value: undefined, warnings, error: 'configuration file is empty'};
  }
  try {
    return {ok: true, value: JSON.parse(text), warnings};
  } catch (firstError) {
    const repaired = stripTrailingCommas(text);
    if (repaired !== text) {
      try {
        const value = JSON.parse(repaired);
        warnings.push('tolerated trailing comma(s) in configuration file; please fix the JSON');
        return {ok: true, value, warnings};
      } catch (_error) {
        // fall through to the original parse error
      }
    }
    return {ok: false, value: undefined, warnings, error: `invalid JSON (${firstError.message})`};
  }
}
