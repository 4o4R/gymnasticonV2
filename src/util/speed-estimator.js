// Provide a simple helper for estimating linear wheel speed when a bike lacks native speed telemetry.

const DEFAULT_CIRCUMFERENCE_M = 2.1;
const DEFAULT_GEAR_FACTOR = 3.0;
const DEFAULT_MIN_SPEED = 0;
const DEFAULT_MAX_SPEED = 25;

function positiveOr(value, fallback) {
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function nonNegativeOr(value, fallback) {
  return Number.isFinite(value) && value >= 0 ? value : fallback;
}

export function estimateSpeedMps(cadenceRpm, options = {}) { // Main export that returns speed in meters per second.
  const circumferenceM = positiveOr(options.circumferenceM, DEFAULT_CIRCUMFERENCE_M);
  const gearFactor = positiveOr(options.gearFactor, DEFAULT_GEAR_FACTOR);
  let min = nonNegativeOr(options.min, DEFAULT_MIN_SPEED);
  let max = nonNegativeOr(options.max, DEFAULT_MAX_SPEED);
  if (min > max) {
    // An inverted clamp range is a configuration error; fall back to defaults
    // instead of letting min override a stationary reading or max freeze speed.
    min = DEFAULT_MIN_SPEED;
    max = DEFAULT_MAX_SPEED;
  }

  const safeCadence = typeof cadenceRpm === 'number' && Number.isFinite(cadenceRpm) ? Math.max(0, cadenceRpm) : 0;
  if (safeCadence === 0) {
    // A stopped crank means zero speed even when a non-zero minimum clamp is configured.
    return 0;
  }
  const revPerSecond = safeCadence / 60; // Convert cadence to crank revolutions per second.
  const wheelRevsPerSecond = revPerSecond * gearFactor; // Scale by the virtual gear ratio to emulate wheel spin.
  const speed = wheelRevsPerSecond * circumferenceM; // Convert wheel revolutions to meters per second using circumference.
  return Math.min(max, Math.max(min, speed)); // Clamp the estimate so we stay within the configured bounds.
}
