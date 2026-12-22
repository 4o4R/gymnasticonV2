import test from '../support/tape.js';
import {HealthMonitor} from '../../util/health-monitor.js';
import {BleServer} from '../../util/ble-server.js';
import {monotonicMs} from '../../util/time.js';

// A Pi without RTC boots at the image date and NTP then steps the wall clock forward.
function withWallClockJump(ms, fn) {
  const realNow = Date.now;
  Date.now = () => realNow() + ms;
  try {
    return fn();
  } finally {
    Date.now = realNow;
  }
}

test('HealthMonitor does not report fresh metrics stale when the wall clock steps forward', t => {
  const monitor = new HealthMonitor(5000);
  const stale = [];
  monitor.on('stale', name => stale.push(name));
  monitor.recordMetric('power', 120);
  try {
    withWallClockJump(30 * 24 * 3600 * 1000, () => monitor.checkHealth());
    t.deepEqual(stale, [], 'no stale event after a 30-day clock step');
  } finally {
    monitor.stop();
  }
  t.end();
});

test('HealthMonitor emits stale only on the transition into staleness', async t => {
  const monitor = new HealthMonitor(5);
  monitor.stopMonitoring();
  const stale = [];
  monitor.on('stale', name => stale.push(name));
  try {
    monitor.recordMetric('power', 120);
    monitor.checkHealth();
    t.deepEqual(stale, [], 'a fresh metric is not reported stale');

    await new Promise(resolve => setTimeout(resolve, 30));
    monitor.checkHealth();
    t.deepEqual(stale, ['power'], 'the stale event is emitted after the threshold');

    monitor.checkHealth();
    t.deepEqual(stale, ['power'], 'a repeated check does not emit again without a transition');

    monitor.recordMetric('power', 130);
    monitor.checkHealth();
    t.deepEqual(stale, ['power'], 'fresh data clears staleness silently');

    await new Promise(resolve => setTimeout(resolve, 30));
    monitor.checkHealth();
    t.deepEqual(stale, ['power', 'power'], 'a second outage emits stale again');
  } finally {
    monitor.stop();
  }
  t.end();
});

test('BleServer.needsRecovery ignores wall clock steps while an advertising restart is pending', t => {
  const server = Object.create(BleServer.prototype);
  server.radioLost = false;
  server.startupTimeoutMs = 10000;
  server.bleno = {__gymnasticonAdvertising: {error: null, restartAt: monotonicMs()}};
  withWallClockJump(30 * 24 * 3600 * 1000, () => {
    t.equal(server.needsRecovery, false, 'a just-started restart is not treated as stalled');
  });
  t.end();
});
