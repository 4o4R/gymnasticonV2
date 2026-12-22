const DEFAULT_SMOOTHING_FACTOR = 0.8;
const MAX_SMOOTHING_FACTOR = 0.999;

export function normalizeSmoothingFactor(value) {
  if (!Number.isFinite(value)) {
    return DEFAULT_SMOOTHING_FACTOR;
  }
  if (value <= 0) {
    return 0;
  }
  return Math.min(value, MAX_SMOOTHING_FACTOR);
}

export class PowerSmoother {
  constructor(smoothingFactor = DEFAULT_SMOOTHING_FACTOR) {
    this.smoothingFactor = normalizeSmoothingFactor(smoothingFactor);
    this.reset();
  }

  reset() {
    this.lastPower = 0;
    this.initialized = false;
  }

  smooth(power) {
    const safePower = Number.isFinite(power) ? power : 0; // Defensive: keep NaN/undefined from poisoning the filter.

    // A real zero is a stop, not a sample to fade toward over the next ride.
    if (safePower <= 0) {
      this.reset();
      return 0;
    }

    if (!this.initialized) {
      // Seed the EWMA with the very first measurement so we broadcast the bike's
      // real watts immediately instead of fading in from zero.
      this.lastPower = safePower;
      this.initialized = true;
      return Math.round(this.lastPower);
    }

    this.lastPower = (this.smoothingFactor * this.lastPower) +
                     ((1 - this.smoothingFactor) * safePower);
    return Math.round(this.lastPower);
  }
}
