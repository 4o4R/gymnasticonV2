// Imported first so the stub opt-in is set before any test module evaluates.
import './test-prelude.mjs';

import '../src/test/app/simulation.js';
import '../src/test/app/app.js';
import '../src/test/app/cli-options.js';
import '../src/test/app/config-report.js';
import '../src/test/app/speed-options.js';
import '../src/test/config/cli-config-pipeline.js';
import '../src/test/config/config-manager.js';
import '../src/test/config/config-schema-validation.js';
import '../src/test/bikes/autodetect.js';
import '../src/test/bikes/bot.js';
import '../src/test/bikes/flywheel.js';
import '../src/test/bikes/ftms.js';
import '../src/test/bikes/ftms-discovery.js';
import '../src/test/bikes/ftms-indoor-bike.js';
import '../src/test/bikes/ic4.js';
import '../src/test/bikes/ic5.js';
import '../src/test/bikes/ic8.js';
import '../src/test/bikes/keiser.js';
import '../src/test/bikes/peloton.js';
import '../src/test/bikes/peloton-detect.js';
import '../src/test/cadence/cadence-sensor-client.js';
import '../src/test/hr/heart-rate-client.js';
import '../src/test/servers/ant-checksum.js';
import '../src/test/servers/ant-lifecycle.js';
import '../src/test/servers/ant-server.js';
import '../src/test/servers/ble-startup.js';
import '../src/test/servers/csc-feature.js';
import '../src/test/servers/csc-service.js';
import '../src/test/servers/cycling-power.js';
import '../src/test/servers/hr-measurement.js';
import '../src/test/speed/speed-sensor-client.js';
import '../src/test/util/adapter-detect.js';
import '../src/test/util/ble-scan.js';
import '../src/test/util/ble-server-startup.js';
import '../src/test/util/bluetooth-shutdown.js';
import '../src/test/util/dropout-filter.js';
import '../src/test/util/hci-patches.js';
import '../src/test/util/health-monitor.js';
import '../src/test/util/mac-address.js';
import '../src/test/util/noble-adapter-binding.js';
import '../src/test/util/optional-deps.js';
import '../src/test/util/power-smoother.js';
import '../src/test/util/runtime-regressions.js';
import '../src/test/util/scan-coordinator.js';
import '../src/test/util/stale-links.js';
import '../src/test/util/timer.js';

import tape from '../src/test/support/tape.js';

async function waitForTests() {
  await new Promise(resolve => tape.onFinish(resolve));
}

waitForTests();
