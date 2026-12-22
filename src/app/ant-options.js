/** Resolve ANT+ settings while preserving explicit CLI precedence over JSON. */
export function resolveAntOptions({antEnabled, antPlus, antAuto, providedOptions = []}) {
  const provided = providedOptions instanceof Set
    ? providedOptions
    : new Set(providedOptions);
  const cliEnabled = provided.has('antEnabled') && typeof antEnabled === 'boolean';
  const cliPlus = !cliEnabled && provided.has('antPlus') && typeof antPlus === 'boolean';
  let enabled;

  if (cliEnabled) {
    enabled = antEnabled;
  } else if (cliPlus) {
    enabled = antPlus;
  } else if (typeof antEnabled === 'boolean') {
    enabled = antEnabled;
  }

  const auto = typeof antAuto === 'boolean' ? antAuto : true;
  return {
    antAuto: auto,
    antEnabled: enabled === undefined ? auto : enabled,
    antEnabledExplicit: cliEnabled || cliPlus,
  };
}
