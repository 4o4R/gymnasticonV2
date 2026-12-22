/**
 * Map flat CLI speed flags onto the nested `speedFallback` option object.
 * Only explicitly provided flags override values loaded from gymnasticon.json.
 */
export const SPEED_FALLBACK_FLAGS = {
  speedCircumference: 'circumferenceM',
  speedGearFactor: 'gearFactor',
  speedMin: 'min',
  speedMax: 'max',
};

const toKebabCase = (name) => name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);

function toCamelCase(name) {
  return String(name).replace(/-([a-z])/g, (_match, letter) => letter.toUpperCase());
}

function readFlagValue(values, flag) {
  if (!values || typeof values !== 'object') {
    return undefined;
  }
  const kebab = toKebabCase(flag);
  if (values[flag] !== undefined) {
    return values[flag];
  }
  if (values[kebab] !== undefined) {
    return values[kebab];
  }
  const camel = toCamelCase(flag);
  return values[camel];
}

function isProvided(provided, flag) {
  return provided.has(flag) || provided.has(toKebabCase(flag));
}

export function hasExplicitSpeedFallback(providedOptions) {
  const provided = providedOptions instanceof Set ? providedOptions : new Set(providedOptions || []);
  return Object.keys(SPEED_FALLBACK_FLAGS).some(key => isProvided(provided, key));
}

export function resolveSpeedFallbackOptions({
  providedOptions,
  values = {},
  configFallback,
  markProvided,
} = {}) {
  const provided = providedOptions instanceof Set ? providedOptions : new Set(providedOptions || []);
  const overrides = {};
  let explicit = false;

  for (const [flag, key] of Object.entries(SPEED_FALLBACK_FLAGS)) {
    if (!isProvided(provided, flag)) {
      continue;
    }
    const value = readFlagValue(values, flag);
    if (value !== undefined) {
      overrides[key] = value;
      explicit = true;
    }
  }

  if (!explicit) {
    return {speedFallback: undefined, explicit: false};
  }

  if (typeof markProvided === 'function') {
    markProvided('speedFallback');
  }

  const normalizedFallback = {};
  if (configFallback && typeof configFallback === 'object' && !Array.isArray(configFallback)) {
    for (const [key, value] of Object.entries(configFallback)) {
      normalizedFallback[toCamelCase(key)] = value;
    }
  }

  return {
    speedFallback: {
      ...normalizedFallback,
      ...overrides,
    },
    explicit: true,
  };
}
