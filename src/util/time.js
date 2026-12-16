// Tiny helpers for working with timestamps in seconds.
import {performance} from 'perf_hooks';

export function nowSeconds() { // Wall-clock seconds; can jump when the system clock is set (e.g. NTP after boot).
  return Date.now() / 1000; // Convert JavaScript's millisecond resolution to seconds as used by BLE specs.
}

// Teaching note: a Raspberry Pi has no battery-backed clock, so the wall clock
// is stepped (often by a large amount) when the network sets the time, which
// can happen mid-ride because the service does not wait for the network.
// Revolution timing must therefore use a clock that only moves forward.
export function monotonicMs() { // Milliseconds from a clock that is never stepped.
  return performance.now();
}

export function monotonicSeconds() { // Seconds from the same never-stepped clock.
  return performance.now() / 1000;
}
