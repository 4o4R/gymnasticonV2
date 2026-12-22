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

export function hasExplicitSpeedFallback(providedOptions) {
  const provided = providedOptions instanceof Set ? providedOptions : new Set(providedOptions || []);
  return Object.keys(SPEED_FALLBACK_FLAGS).some(key => provided.has(key));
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
    if (provided.has(flag) && values[flag] !== undefined) {
      overrides[key] = values[flag];
      explicit = true;
    }
  }

  if (!explicit) {
    return {speedFallback: undefined, explicit: false};
  }

  if (typeof markProvided === 'function') {
    markProvided('speedFallback');
  }

  return {
    speedFallback: {
      ...(configFallback && typeof configFallback === 'object' ? configFallback : {}),
      ...overrides,
    },
    explicit: true,
  };
}
