import {EventEmitter} from 'events';
import {existsSync, unlinkSync} from 'fs';
import {join} from 'path';

import test from '../support/tape.js';
import sinon from '../support/sinon.js';
import {App, resolveBikeConnectTimeoutSeconds, resolveServerAdapters} from '../../app/app.js';
import {GymnasticonApp} from '../../app/gymnasticon-app.js';
import {options as cliOptions} from '../../app/cli-options.js';
import {resolveAntOptions} from '../../app/ant-options.js';
import {DEFAULT_NAME as DEFAULT_SERVER_NAME} from '../../servers/ble/index.js';
import {chooseAdapterRoles} from '../../util/adapter-detect.js';
import {estimateSpeedMps} from '../../util/speed-estimator.js';
import {createBikeClient} from '../../bikes/index.js';

const TEST_MULTI_ROLE_INFO = {capable: false, reason: 'test', model: null};

function createTestApp(overrides = {}) {
  const noble = new EventEmitter();
  noble.state = 'poweredOn';

  const healthMonitor = {
    on() {},
    stop() {},
    recordMetric() {},
  };

  return new App({
    noble,
    antEnabled: false,
    healthMonitor,
    bleMultiOutput: false,
    serverAdapters: ['hci0'],
    multiRoleInfo: TEST_MULTI_ROLE_INFO,
    ...overrides,
  });
}

function createFakeAntServer({hrmEnabled = false} = {}) {
  return {
    isRunning: false,
    hrmEnabled,
    hrmInterval: null,
    setHrmEnabledCalls: [],
    hrUpdates: [],
    stopCalls: 0,
    setHrmEnabled(value) {
      const next = Boolean(value);
      if (next === this.hrmEnabled) {
        return;
      }
      this.setHrmEnabledCalls.push(next);
      this.hrmEnabled = next;
    },
    updateHeartRate(value) {
      this.hrUpdates.push(value);
    },
    stop() {
      this.stopCalls += 1;
      this.isRunning = false;
    },
    start() {
      this.isRunning = true;
    },
  };
}

function createFakeBleServer() {
  const heartRates = [];
  return {
    entries: [],
    heartRates,
    ensureCscCapabilities() {},
    updatePower() {},
    updateCsc() {},
    updateHeartRate(value) {
      heartRates.push(value);
    },
  };
}

// Decode what an ANT+/BLE receiver would display from consecutive event
// snapshots ({revolutions, timestamp}). A reading needs two real events, so
// nothing is decoded until the first revolution has been reported.
function receiverReadings(snapshots, unitsPerRevolution) {
  const readings = [];
  let previous = null;
  for (const snapshot of snapshots) {
    if (previous && previous.revolutions > 0 && snapshot.revolutions !== previous.revolutions) {
      const revolutions = snapshot.revolutions - previous.revolutions;
      const seconds = snapshot.timestamp - previous.timestamp;
      readings.push((revolutions * unitsPerRevolution) / seconds);
    }
    previous = snapshot;
  }
  return readings;
}

function destroyTestApp(app) {
  process.removeListener('unhandledRejection', app.rejectionHandler);
  process.removeListener('uncaughtException', app.errorHandler);
}

test('App.onBikeDisconnect() tolerates an early disconnect before BLE startup', (t) => {
  const app = createTestApp();
  try {
    t.doesNotThrow(() => {
      app.onBikeDisconnect({address: '00:00:00:00:00:00'});
    }, 'disconnect handler should not require an initialized BLE server');

    t.equal(app.pendingRestartReason, 'bike-disconnect', 'disconnect still requests a restart');
  } finally {
    destroyTestApp(app);
  }
  t.end();
});

test('App.onHeartRate() records heart-rate updates before the BLE server exists', (t) => {
  const app = createTestApp();
  try {
    t.doesNotThrow(() => {
      app.onHeartRate(123);
    }, 'heart-rate updates before BLE startup are ignored');
    t.deepEqual(app.externalHeartRate && app.externalHeartRate.value, 123, 'the reading is still cached for later output');
    app.onHeartRate(0);
    t.equal(app.externalHeartRate, null, 'zero clears the cached sensor reading');
  } finally {
    destroyTestApp(app);
  }

  t.end();
});

test('App.clearRestartRequest() removes stale restart state after a failed startup', (t) => {
  const app = createTestApp();
  try {
    app.requestRestart('bike-disconnect');
    app.clearRestartRequest();

    t.equal(app.pendingRestartReason, null, 'pending restart reason cleared');
    t.equal(app.restartReason, null, 'active restart reason cleared');
    t.equal(app.restartSignal, null, 'restart signal cleared');
  } finally {
    destroyTestApp(app);
  }

  t.end();
});

test('App defaults use the GymnasticonV2 BLE advertisement name', (t) => {
  const app = createTestApp();
  try {
    t.equal(app.opts.serverName, 'GymnasticonV2', 'app default server name matches the BLE branding choice');
    t.equal(DEFAULT_SERVER_NAME, 'GymnasticonV2', 'BLE server fallback name matches the app default');
  } finally {
    destroyTestApp(app);
  }

  t.end();
});

test('GymnasticonApp start builds helpers from merged config values', async t => {
  const originalStart = App.prototype.start;
  const originalLog = console.log;
  let captured = null;
  App.prototype.start = async function() {
    captured = this;
  };
  console.log = () => {};
  const noble = Object.assign(new EventEmitter(), {state: 'poweredOn'});
  const configManager = {
    configPath: '/tmp/gymnasticon-test.json',
    source: 'file',
    invalidKeys: {},
    filledFromDefaults: [],
    load: async () => ({
      powerSmoothing: 0.4,
      healthCheckInterval: 1234,
      connectionTimeout: 4321,
      connectionRetries: 2,
      antEnabled: false,
      heartRateEnabled: false,
    }),
  };
  let wrapper;
  try {
    wrapper = new GymnasticonApp({noble, configManager});
    t.equal(wrapper.metricsProcessor, null, 'helpers are deferred until start');
    await wrapper.start();
    t.ok(captured, 'App started');
    t.equal(captured.metricsProcessor, wrapper.metricsProcessor, 'App uses the wrapper metrics processor');
    t.equal(wrapper.metricsProcessor.powerSmoother.smoothingFactor, 0.4, 'powerSmoothing from config applied');
    t.equal(captured.healthMonitor, wrapper.healthMonitor, 'App uses the wrapper health monitor');
    t.equal(wrapper.healthMonitor.checkInterval, 1234, 'healthCheckInterval from config applied');
    t.equal(captured.connectionManager, wrapper.connectionManager, 'App uses the wrapper connection manager');
    t.equal(wrapper.connectionManager.connectionTimeout, 4321, 'connectionTimeout from config applied');
    t.equal(wrapper.connectionManager.maxRetries, 2, 'connectionRetries from config applied');
  } finally {
    if (captured) {
      process.removeListener('unhandledRejection', captured.rejectionHandler);
      process.removeListener('uncaughtException', captured.errorHandler);
    }
    wrapper?.healthMonitor?.stop();
    App.prototype.start = originalStart;
    console.log = originalLog;
  }
  t.end();
});

test('GymnasticonApp preserves injected helpers and stops health monitoring on startup failure', async t => {
  const originalStart = App.prototype.start;
  const originalLog = console.log;
  App.prototype.start = async () => {
    throw new Error('startup failed');
  };
  console.log = () => {};
  const noble = Object.assign(new EventEmitter(), {state: 'poweredOn'});
  const metricsProcessor = {reset() {}, process() { return {power: 0}; }};
  const connectionManager = {connect() {}};
  let healthStops = 0;
  const healthMonitor = {on() {}, stop() { healthStops += 1; }};
  const configManager = {
    configPath: '/tmp/gymnasticon-test.json',
    source: 'file',
    invalidKeys: {},
    filledFromDefaults: [],
    load: async () => ({powerSmoothing: 0.2, antEnabled: false, heartRateEnabled: false}),
  };
  let wrapper;
  try {
    wrapper = new GymnasticonApp({noble, configManager, metricsProcessor, healthMonitor, connectionManager});
    let failure;
    await wrapper.start().catch(error => { failure = error; });
    t.match(failure?.message, /startup failed/, 'startup failure surfaces');
    t.equal(wrapper.metricsProcessor, metricsProcessor, 'injected metrics processor preserved');
    t.equal(wrapper.healthMonitor, healthMonitor, 'injected health monitor preserved');
    t.equal(wrapper.connectionManager, connectionManager, 'injected connection manager preserved');
    t.equal(healthStops, 1, 'health monitoring is stopped when App.start fails');
  } finally {
    if (wrapper?.app) {
      process.removeListener('unhandledRejection', wrapper.app.rejectionHandler);
      process.removeListener('uncaughtException', wrapper.app.errorHandler);
    }
    App.prototype.start = originalStart;
    console.log = originalLog;
  }
  t.end();
});

test('GymnasticonApp stop always stops health monitoring and preserves the first error', async t => {
  const originalLog = console.log;
  console.log = () => {};
  try {
    const wrapper = new GymnasticonApp({configManager: {configPath: '/tmp/gymnasticon-test.json'}});
    wrapper.app = {stop: async () => { throw new Error('app stop failed'); }};
    let stops = 0;
    wrapper.healthMonitor = {stop: async () => { stops += 1; throw new Error('monitor stop failed'); }};
    let failure;
    await wrapper.stop().catch(error => { failure = error; });
    t.match(failure?.message, /app stop failed/, 'first shutdown error is preserved');
    t.equal(stops, 1, 'health monitor still stopped after App.stop fails');

    wrapper.app = {stop: async () => {}};
    wrapper.healthMonitor = {stop: async () => { throw new Error('monitor stop failed'); }};
    failure = null;
    await wrapper.stop().catch(error => { failure = error; });
    t.match(failure?.message, /monitor stop failed/, 'health monitor shutdown error surfaces when App.stop succeeds');
  } finally {
    console.log = originalLog;
  }
  t.end();
});

test('App.integrateKinematics() keeps CSC event timestamps stable until revolutions change', (t) => {
  const app = createTestApp();
  try {
    app.integrateKinematics(0, 0, 100);
    t.equal(app.crank.revolutions, 0, 'starts with zero crank revolutions');
    t.equal(app.wheel.revolutions, 0, 'starts with zero wheel revolutions');
    t.equal(app.crank.timestamp, 0, 'crank event timestamp stays at zero before first revolution');
    t.equal(app.wheel.timestamp, 0, 'wheel event timestamp stays at zero before first revolution');

    app.integrateKinematics(0, 0, 110);
    t.equal(app.crank.timestamp, 0, 'crank timestamp does not advance when cadence is zero');
    t.equal(app.wheel.timestamp, 0, 'wheel timestamp does not advance when speed is zero');

    app.integrateKinematics(120, 8, 111);
    t.ok(app.crank.revolutions > 0, 'crank revolutions advance when cadence is positive');
    t.ok(app.wheel.revolutions > 0, 'wheel revolutions advance when speed is positive');
    // Event times live on the internal kinematics timeline, which advanced by
    // the 10 s and 1 s gaps: the 111 s sample ends at timeline 11.
    // 120 rpm for 1 s is exactly 2 crank revolutions, completed at 11.
    t.equal(app.crank.revolutions, 2, 'whole crank revolutions are reported');
    t.equal(app.crank.timestamp, 11, 'crank timestamp marks when the last whole revolution happened');
    // 8 m/s on a 2.1 m wheel is 3.8095 rev/s, so 1 s ends 0.8095 rev past
    // revolution 3: that revolution happened 0.8095 / 3.8095 s before 11.
    t.equal(app.wheel.revolutions, 3, 'whole wheel revolutions are reported');
    t.ok(Math.abs(app.wheel.timestamp - (11 - 0.8095238 / 3.8095238)) < 1e-6,
      `wheel timestamp marks when the last whole revolution happened (got ${app.wheel.timestamp})`);
  } finally {
    destroyTestApp(app);
  }

  t.end();
});

test('App.startOptionalSensors() delays and serializes optional speed/cadence discovery', async (t) => {
  const app = createTestApp({speedSensorEnabled: true, cadenceSensorEnabled: true});
  const order = [];
  try {
    app.hrClient = null;
    app.sensorDiscoveryDelayMs = 7;
    app.sleep = async (ms) => {
      order.push(`sleep:${ms}`);
    };
    app.connectSpeedSensor = async () => {
      order.push('speed-start');
      await Promise.resolve();
      order.push('speed-end');
    };
    app.connectCadenceSensor = async () => {
      order.push('cadence-start');
    };

    await app.startOptionalSensors();

    t.deepEqual(order, ['sleep:7', 'speed-start', 'speed-end', 'cadence-start'], 'speed and cadence discovery run after the delay and do not overlap');
  } finally {
    destroyTestApp(app);
  }
});

test('App optional BLE speed/cadence sensors are opt-in and use conservative scan options', async (t) => {
  const defaults = createTestApp();
  const app = createTestApp({
    speedSensorEnabled: true,
    speedSensorName: 'Wahoo Speed',
    cadenceSensorEnabled: true,
    cadenceSensorName: 'Wahoo Cadence',
  });
  const constructed = [];
  class FakeSensorClient extends EventEmitter {
    constructor(noble, options) {
      super();
      constructed.push({noble, options});
    }
    async connect() {}
    async disconnect() {}
  }

  try {
    t.equal(defaults.speedSensorEnabled, false, 'speed sensor scanning is disabled by default');
    t.equal(defaults.cadenceSensorEnabled, false, 'cadence sensor scanning is disabled by default');

    app.SpeedSensorClient = FakeSensorClient;
    app.CadenceSensorClient = FakeSensorClient;

    await app.connectSpeedSensor();
    await app.connectCadenceSensor();

    t.equal(constructed.length, 2, 'both optional sensor clients are constructed when enabled');
    constructed.forEach(({noble, options}) => {
      t.equal(noble, app.noble, 'uses the bike noble instance for optional accessory scans');
      t.equal(options.connectTimeout, 8, 'uses the short optional accessory scan window');
      t.equal(options.retryDelay, 60000, 'starts no-sensor retries at one minute');
      t.equal(options.maxRetryDelay, 300000, 'caps no-sensor retry delay at five minutes');
    });
    t.equal(constructed[0].options.deviceName, 'Wahoo Speed', 'speed sensor name filter is passed');
    t.equal(constructed[0].options.wheelCircumferenceM, app.speedOptions.circumferenceM, 'speed sensor gets the configured circumference');
    t.equal(constructed[1].options.deviceName, 'Wahoo Cadence', 'cadence sensor name filter is passed');
  } finally {
    await app.stopOptionalSensorDiscovery('test').catch(() => {});
    destroyTestApp(defaults);
    destroyTestApp(app);
  }
});

test('App keeps exactly one heart-rate listener across client rebuilds', async (t) => {
  const noble = new EventEmitter();
  noble.state = 'poweredOn';
  const created = [];
  class FakeHeartRateClient extends EventEmitter {
    constructor(hrNoble, options) {
      super();
      this.noble = hrNoble;
      this.options = options;
      this.disconnectCalls = 0;
      this.connect = async () => {};
      created.push(this);
    }
    async disconnect() {
      this.disconnectCalls += 1;
    }
  }
  const app = new App({
    noble,
    antEnabled: false,
    healthMonitor: {on() {}, stop() {}, recordMetric() {}},
    bleMultiOutput: false,
    serverAdapters: ['hci0'],
    multiRoleInfo: TEST_MULTI_ROLE_INFO,
    multiAdapter: true,
    heartRateEnabled: true,
    serverName: 'GymSelfName',
    HeartRateClient: FakeHeartRateClient,
  });
  try {
    t.equal(created.length, 1, 'the initial client is constructed');
    t.deepEqual(created[0].options.excludeLocalNames, ['GymSelfName'], 'the client is told to ignore our own advertisement');
    const attached = () => app.hrClient.listeners('heartRate')
      .filter(listener => listener === app.onHeartRateBound).length;
    t.equal(attached(), 1, 'exactly one handler is attached initially');

    await app.connectHeartRateSensor();
    await app.connectHeartRateSensor();
    t.equal(attached(), 1, 'connect attempts do not attach duplicate listeners');

    await app.rebuildHeartRateClient();
    t.equal(created.length, 2, 'rebuild creates a fresh client');
    t.equal(created[0].disconnectCalls, 1, 'the old client is disconnected');
    t.equal(attached(), 1, 'the rebuilt client has exactly one handler');
    t.deepEqual(created[1].options.excludeLocalNames, ['GymSelfName'], 'rebuilt clients keep the self-exclusion');
  } finally {
    await app.stop().catch(() => {});
    destroyTestApp(app);
  }
  t.end();
});

test('App.onBikeDisconnect() stops optional speed/cadence sensor discovery', async (t) => {
  const app = createTestApp();
  let speedDisconnects = 0;
  let cadenceDisconnects = 0;
  class FakeSensorClient extends EventEmitter {
    constructor(onDisconnect) {
      super();
      this.onDisconnect = onDisconnect;
    }
    async disconnect() {
      this.onDisconnect();
    }
  }

  try {
    app.speedSensor = new FakeSensorClient(() => {
      speedDisconnects += 1;
    });
    app.cadenceSensor = new FakeSensorClient(() => {
      cadenceDisconnects += 1;
    });
    app.speedSensorConnected = true;
    app.cadenceSensorConnected = true;
    app.stopServerAdvertising = async () => {};

    app.onBikeDisconnect({address: 'AA:BB:CC:DD:EE:FF'});
    await Promise.resolve();

    t.equal(speedDisconnects, 1, 'speed sensor discovery is stopped');
    t.equal(cadenceDisconnects, 1, 'cadence sensor discovery is stopped');
    t.equal(app.speedSensor, null, 'speed client reference is cleared');
    t.equal(app.cadenceSensor, null, 'cadence client reference is cleared');
    t.equal(app.speedSensorConnected, false, 'speed connected state is cleared');
    t.equal(app.cadenceSensorConnected, false, 'cadence connected state is cleared');
    t.equal(app.pendingRestartReason, 'bike-disconnect', 'bike reconnect is still requested');
  } finally {
    destroyTestApp(app);
  }
});

test('App.run() logs waiting for the bike once and throttles repeated idle failures', async (t) => {
  const logs = [];
  const errors = [];
  const quietFlags = [];
  let attempts = 0;
  let now = 1700000000000;
  const realDateNow = Date.now;
  const app = createTestApp();
  try {
    Date.now = () => now;
    app.createBikeClient = async (options) => {
      quietFlags.push(Boolean(options.quietDiscovery));
      attempts += 1;
      const bike = new EventEmitter();
      bike.address = 'AA:BB:CC:DD:EE:FF';
      bike.connect = async () => {
        throw new Error('Unable to find Keiser bike - check bike power and BLE signal');
      };
      bike.disconnect = async () => {};
      return bike;
    };
    app.sleep = async () => {
      if (attempts === 1) {
        now += 1000;
      } else if (attempts === 2) {
        now += 10 * 60 * 1000;
      } else {
        app.keepRunning = false;
      }
    };
    app.minimumRetryDelayMs = 0;
    app.opts.connectionRetryDelay = 25;
    app.logger = {
      log: (...args) => logs.push(args.join(' ')),
      warn: (...args) => logs.push(`warn:${args.join(' ')}`),
      error: (...args) => errors.push(args.join(' ')),
    };
    app.attachNobleDiagnostics = () => {};
    app.ensureBluetoothPoweredOn = async () => {};

    await app.run();

    t.equal(attempts, 3, 'idle bike discovery keeps retrying');
    t.deepEqual(quietFlags, [false, true, true], 'repeat discovery cycles are quiet');
    t.equal(errors.length, 0, 'expected bike-wait failures do not log error stacks');
    const waitingLines = logs.filter(line => line.includes('waiting for the bike'));
    t.equal(waitingLines.length, 2, 'first failure and 10-minute summary are logged');
    t.ok(waitingLines[0].includes('Unable to find Keiser bike'), 'first failure keeps the diagnostic reason');
    t.ok(waitingLines[1].includes('3 scan attempts'), 'repeat summary includes the scan count');
    t.equal(logs.filter(line => line.includes('connecting to bike...')).length, 1, 'connection banner is not repeated while waiting');
    t.equal(logs.filter(line => line.includes('retrying connection in')).length, 0, 'retry delay line is not repeated while waiting');
  } finally {
    Date.now = realDateNow;
    app.keepRunning = false;
    app.maintenanceInterval.cancel();
    await app.stop().catch(() => {});
    destroyTestApp(app);
  }
  t.end();
});

test('App.run() logs bike connect-watchdog failures every time', async (t) => {
  const logs = [];
  const errors = [];
  let attempts = 0;
  const app = createTestApp();
  try {
    app.createBikeClient = async () => {
      attempts += 1;
      const bike = new EventEmitter();
      bike.address = 'AA:BB:CC:DD:EE:FF';
      bike.connect = async () => {
        throw new Error('bike connect watchdog expired');
      };
      bike.disconnect = async () => {};
      return bike;
    };
    app.sleep = async () => {
      if (attempts >= 2) {
        app.keepRunning = false;
      }
    };
    app.minimumRetryDelayMs = 0;
    app.opts.connectionRetryDelay = 25;
    app.logger = {
      log: (...args) => logs.push(args.join(' ')),
      warn: () => {},
      error: (...args) => errors.push(args.join(' ')),
    };
    app.attachNobleDiagnostics = () => {};
    app.ensureBluetoothPoweredOn = async () => {};

    await app.run();

    t.equal(attempts, 2, 'connect-watchdog failures keep retrying');
    t.equal(errors.filter(line => line.includes('bike connect watchdog expired')).length, 2,
      'connect-watchdog failure is logged in full every time');
    t.equal(logs.filter(line => line.includes('waiting for the bike')).length, 0,
      'connect-watchdog failure is not treated as quiet waiting');
    t.equal(logs.filter(line => line.includes('retrying connection in')).length, 2,
      'retry delay is logged for each connect-watchdog failure');
  } finally {
    app.keepRunning = false;
    app.maintenanceInterval.cancel();
    await app.stop().catch(() => {});
    destroyTestApp(app);
  }
  t.end();
});

test('App.run() resets the waiting-log throttle after a successful connection', async (t) => {
  const logs = [];
  let attempts = 0;
  let sleeps = 0;
  const app = createTestApp();
  try {
    app.createBikeClient = async () => {
      const attempt = ++attempts;
      const bike = new EventEmitter();
      bike.address = 'AA:BB:CC:DD:EE:FF';
      bike.connect = async () => {
        if (attempt !== 2) {
          throw new Error('Unable to find Keiser bike - check bike power and BLE signal');
        }
      };
      bike.disconnect = async () => {};
      return bike;
    };
    app.sleep = async () => {
      sleeps += 1;
      if (sleeps >= 2) {
        app.keepRunning = false;
      }
    };
    app.minimumRetryDelayMs = 0;
    app.opts.connectionRetryDelay = 25;
    app.logger = {
      log: (...args) => logs.push(args.join(' ')),
      warn: () => {},
      error: (...args) => logs.push(`error:${args.join(' ')}`),
    };
    app.attachNobleDiagnostics = () => {};
    app.ensureBluetoothPoweredOn = async () => {};
    app.ensureServerStarted = async () => {};
    app.startOptionalSensors = async () => {};
    app.waitForRestartSignal = async () => {};

    await app.run();

    t.equal(attempts, 3, 'waiting, connection, then waiting again');
    t.equal(sleeps, 2, 'retry sleeps surround the successful connection');
    const waitingLines = logs.filter(line => line.includes('waiting for the bike'));
    t.equal(waitingLines.length, 2, 'waiting is logged immediately again after a connection resets the throttle');
    t.ok(waitingLines[1].includes('Unable to find Keiser bike'),
      'second waiting log is a fresh first-failure line rather than a summary');
  } finally {
    app.keepRunning = false;
    app.maintenanceInterval.cancel();
    await app.stop().catch(() => {});
    destroyTestApp(app);
  }
  t.end();
});

test('App.run() slows bike scanning after 20 minutes of continuous waiting and resets on connect', async (t) => {
  const delays = [];
  let attempts = 0;
  let waitCalls = 0;
  let now = 1700000000000;
  const realDateNow = Date.now;
  const app = createTestApp();
  try {
    Date.now = () => now;
    app.createBikeClient = async () => {
      const attempt = ++attempts;
      const bike = new EventEmitter();
      bike.address = 'AA:BB:CC:DD:EE:FF';
      bike.connect = async () => {
        if (attempt !== 3) {
          throw new Error('Unable to find Keiser bike - check bike power and BLE signal');
        }
      };
      bike.disconnect = async () => {};
      return bike;
    };
    app.sleep = async (ms) => {
      delays.push(ms);
      if (delays.length === 1) {
        now += 20 * 60 * 1000;
      } else if (delays.length === 3) {
        app.keepRunning = false;
      }
    };
    app.minimumRetryDelayMs = 0;
    app.opts.connectionRetryDelay = 5;
    app.logger = {log() {}, warn() {}, error() {}};
    app.attachNobleDiagnostics = () => {};
    app.ensureBluetoothPoweredOn = async () => {};
    app.ensureServerStarted = async () => {};
    app.startOptionalSensors = async () => {};
    app.waitForRestartSignal = async () => { waitCalls += 1; };

    await app.run();

    t.equal(attempts, 4, 'waiting, long-idle waiting, connected ride, then waiting again');
    t.equal(waitCalls, 1, 'successful connection reaches the restart wait');
    t.deepEqual(delays, [5, 20000, 5],
      'retry gap grows to 20s after 20 minutes of waiting and resets to configured delay on connect');
  } finally {
    Date.now = realDateNow;
    app.keepRunning = false;
    app.maintenanceInterval.cancel();
    await app.stop().catch(() => {});
    destroyTestApp(app);
  }
  t.end();
});

test('App.run() retries cold-start bike discovery until a bike appears, then starts advertising', async (t) => {
  const logs = [];
  const sleepCalls = [];
  const serverEvents = [];
  let connectionAttempt = 0;

  const server = {
    async start() {
      serverEvents.push(`start:${connectionAttempt}`);
    },
    async stop() {
      serverEvents.push(`stop:${connectionAttempt}`);
    },
    ensureCscCapabilities() {},
    updatePower() {},
    updateCsc() {},
    updateHeartRate() {},
  };

  const app = createTestApp();
  try {
    app.createBikeClient = async () => {
      const attempt = ++connectionAttempt;
      const bike = new EventEmitter();
      bike.address = 'AA:BB:CC:DD:EE:FF';
      bike.connect = async () => {
        logs.push(`connect:${attempt}`);
        if (attempt === 1) {
          throw new Error('bike asleep');
        }
      };
      bike.disconnect = async () => {
        logs.push(`disconnect:${attempt}`);
      };
      return bike;
    };
    app.sleep = async (ms) => {
      sleepCalls.push(ms);
    };
    app.minimumRetryDelayMs = 0;
    app.opts.connectionRetryDelay = 25;
    app.server = server;
    app.logger = {
      log: (...args) => logs.push(`log:${args.join(' ')}`),
      warn: (...args) => logs.push(`warn:${args.join(' ')}`),
      error: (...args) => logs.push(`error:${args.join(' ')}`),
    };
    app.attachNobleDiagnostics = () => {};
    app.ensureBluetoothPoweredOn = async () => {};
    app.startOptionalSensors = async () => {
      logs.push('optional-sensors-started');
    };
    app.waitForRestartSignal = async () => {
      logs.push('wait-for-restart');
      app.keepRunning = false;
    };

    await app.run();

    t.equal(connectionAttempt, 2, 'bike discovery retried after the initial cold-start miss');
    t.deepEqual(sleepCalls, [25], 'retry delay applied between cold-start attempts');
    t.equal(serverEvents[0], 'start:2', 'BLE advertising only starts after the successful connect');
    t.ok(logs.includes('optional-sensors-started'), 'optional sensors start after the bike connects');
    t.ok(logs.includes('wait-for-restart'), 'run loop reaches steady connected state after the bike appears');
  } finally {
    destroyTestApp(app);
  }
});

test('App.ensureBluetoothPoweredOn() reinitializes when adapter is up but probe scan fails', async (t) => {
  const app = createTestApp();
  let setBikeAdapterCalls = 0;
  let reinitCalls = 0;
  let waitCalls = 0;
  try {
    app.noble.state = 'unknown';
    app.attachNobleDiagnostics = () => {};
    app.isAdapterUp = () => true;
    app.probeNobleScan = async () => false;
    app.waitForNobleStateChange = async () => {
      waitCalls += 1;
      return 'unknown';
    };
    app.getFallbackAdapters = () => ['hci1'];
    app.setBikeAdapter = () => {
      setBikeAdapterCalls += 1;
      return true;
    };
    app.reinitializeNoble = async () => {
      reinitCalls += 1;
      app.noble.state = 'poweredOn';
    };

    await app.ensureBluetoothPoweredOn();

    t.equal(waitCalls, 0, 'does not wait for stateChange when scan probe already proved adapter is unusable');
    t.equal(setBikeAdapterCalls, 1, 'tries a fallback adapter when available');
    t.equal(reinitCalls, 1, 'reinitializes noble instead of continuing in degraded mode');
  } finally {
    destroyTestApp(app);
  }
});

test('App.ensureBluetoothPoweredOn() returns immediately when adapter-up probe succeeds', async (t) => {
  const app = createTestApp();
  let reinitCalls = 0;
  try {
    app.noble.state = 'unknown';
    app.attachNobleDiagnostics = () => {};
    app.isAdapterUp = () => true;
    app.probeNobleScan = async () => true;
    app.reinitializeNoble = async () => {
      reinitCalls += 1;
    };

    await app.ensureBluetoothPoweredOn();
    t.equal(reinitCalls, 0, 'skips reinitialization when scan probe proves noble can scan');
  } finally {
    destroyTestApp(app);
  }
});

test('App.startAnt() treats ANT+ as USB transport independent from BLE adapter assignment', (t) => {
  const app = createTestApp();
  const logs = [];
  let started = 0;
  try {
    app.antEnabled = true;
    app.logger = {
      log: (...args) => logs.push(args.join(' ')),
      warn: () => {},
      error: () => {},
    };
    app.antStick = {
      is_present: () => true,
      open: () => true,
      on() {},
      close() {},
    };
    app.antServer = {
      isRunning: false,
      start: () => {
        started += 1;
      },
      stop() {},
    };

    app.setBikeAdapter('hci1', 'test-fallback');
    app.startAnt();
    t.equal(started, 0, 'ANT+ server does not start until the stick signals startup');
    // Simulate the stick completing its init handshake (the gd-ant-plus
    // 'startup' event fires asynchronously after open(), not on open()).
    app.onAntStickStartup();
    t.equal(started, 1, 'ANT+ server starts even after bike BLE adapter is reassigned');
    t.ok(
      logs.some(line => line.includes('BLE adapter selection does not affect ANT+ USB transport')),
      'logs clarify that ANT+ uses separate USB transport'
    );
  } finally {
    destroyTestApp(app);
  }

  t.end();
});

test('App.stopAnt() clears server intent and ignores late stick startup', (t) => {
  const app = createTestApp();
  let starts = 0;
  let stops = 0;
  let opens = 0;
  app.antEnabled = true;
  app.logger = {log() {}, warn() {}, error() {}};
  app.antServer = {
    isRunning: false,
    start: () => { starts += 1; },
    stop: () => { stops += 1; },
  };
  app.antStick = {
    is_present: () => true,
    open: () => { opens += 1; return true; },
    on() {},
    close() { return Promise.resolve(); },
  };
  try {
    app.startAnt();
    t.equal(opens, 1, 'stick opened');
    t.equal(app.antStartPending, true, 'startup is pending');
    app.stopAnt();
    t.equal(stops, 1, 'server stop called to clear its wanted state');
    t.equal(app.antStartPending, false, 'pending startup cleared');
    app.onAntStickStartup();
    t.equal(starts, 0, 'late startup from a stopped stick does not broadcast');
  } finally {
    destroyTestApp(app);
  }
  t.end();
});

test('App.startAnt() waits for a prior stick close before reopening', async t => {
  const app = createTestApp();
  let starts = 0;
  let stops = 0;
  let opens = 0;
  let closes = 0;
  let releaseClose;
  app.antEnabled = true;
  app.logger = {log() {}, warn() {}, error() {}};
  app.antServer = {
    isRunning: false,
    start: () => { starts += 1; },
    stop: () => { stops += 1; },
  };
  app.antStick = {
    is_present: () => true,
    open: () => { opens += 1; return true; },
    on() {},
    close() {
      closes += 1;
      if (closes === 1) {
        return new Promise(resolve => { releaseClose = resolve; });
      }
      return Promise.resolve();
    },
  };
  try {
    app.startAnt();
    t.equal(opens, 1, 'first open starts');
    app.stopAnt();
    t.equal(closes, 1, 'first close pending');
    app.startAnt();
    t.equal(opens, 1, 'reopen waits for the previous close to finish');
    releaseClose();
    await new Promise(resolve => setImmediate(resolve));
    t.equal(opens, 2, 'queued open runs after close releases the device');
    t.equal(app.antStartPending, true, 'new open awaits its startup event');
    t.equal(starts, 0, 'broadcast still waits for startup');
    app.onAntStickStartup();
    t.equal(starts, 1, 'startup starts the server');
    t.equal(stops, 1, 'server was not stopped on successful restart');
  } finally {
    app.antEnabled = false;
    await app.stop().catch(() => {});
    destroyTestApp(app);
  }
  t.end();
});

test('App.stopAnt() cancels a start queued behind a pending stick close', async t => {
  const app = createTestApp();
  let opens = 0;
  let stops = 0;
  let releaseClose;
  app.antEnabled = true;
  app.logger = {log() {}, warn() {}, error() {}};
  app.antServer = {
    isRunning: false,
    start() {},
    stop: () => { stops += 1; },
  };
  app.antStick = {
    is_present: () => true,
    open: () => { opens += 1; return true; },
    on() {},
    close() {
      return new Promise(resolve => { releaseClose = resolve; });
    },
  };
  try {
    app.startAnt();
    t.equal(opens, 1, 'first open succeeds');
    app.stopAnt();
    t.equal(stops, 1, 'first stop begins close');
    app.startAnt();
    t.equal(opens, 1, 'reopen is queued behind close');
    app.stopAnt();
    t.equal(stops, 2, 'second stop cancels the queued start');
    releaseClose();
    await new Promise(resolve => setImmediate(resolve));
    t.equal(opens, 1, 'cancelled start does not reopen the stick');
    t.equal(app.antStartPending, false, 'no pending startup remains');
  } finally {
    app.antEnabled = false;
    await app.stop().catch(() => {});
    destroyTestApp(app);
  }
  t.end();
});

test('App.stopAnt() closes a reopened stick before its startup event fires', (t) => {
  const app = createTestApp();
  let opens = 0;
  let closes = 0;
  app.antEnabled = true;
  app.logger = {log() {}, warn() {}, error() {}};
  app.antStick = {
    is_present: () => true,
    open: () => { opens += 1; return true; },
    on() {},
    close: () => { closes += 1; },
  };
  app.antServer = {isRunning: false, start() {}, stop() {}};
  try {
    app.startAnt();
    app.stopAnt();
    t.equal(closes, 1, 'first open is closed');
    app.startAnt();
    t.equal(opens, 2, 'stick reopens');
    t.equal(app.antStickClosed, false, 'successful open marks the stick open before startup');
    app.stopAnt();
    t.equal(closes, 2, 'reopened stick is closed even when startup has not fired');
  } finally {
    destroyTestApp(app);
  }
  t.end();
});

test('App.maintainConnections() opens an ANT+ stick that appears mid-ride', async t => {
  const app = createTestApp({
    antEnabled: true,
    heartRateEnabled: false,
    detectAdapters: () => ({adapters: ['hci0']}),
  });
  app.logger = {log() {}, warn() {}, error() {}};
  let present = false;
  let opens = 0;
  let starts = 0;
  app.antStick = {
    is_present: () => present,
    open: () => { opens += 1; return true; },
    on() {},
    close() {},
  };
  app.antServer = {
    isRunning: false,
    start() {
      starts += 1;
      this.isRunning = true;
    },
    stop() {
      this.isRunning = false;
    },
  };
  app.bikeConnected = true;
  app.serverStarted = true;
  app.server = {entries: [{server: {state: 'started'}}], degraded: false};
  app.lastAdapterProbeAt = Date.now();
  try {
    await app.maintainConnections();
    t.equal(opens, 0, 'no ANT+ open while the stick is absent');
    present = true;
    await app.maintainConnections();
    t.equal(opens, 0, 'presence probe is throttled inside the 10s interval');
    app.lastAntPresenceCheck = 0;
    await app.maintainConnections();
    t.equal(opens, 1, 'a stick inserted mid-ride is opened');
    t.equal(app.antStartPending, true, 'startup remains pending until the stick handshake completes');
    t.equal(starts, 0, 'server does not start before the startup event');
    app.onAntStickStartup();
    t.equal(starts, 1, 'startup event starts the ANT+ server');
    t.equal(app.antServer.isRunning, true, 'ANT+ output is running');
  } finally {
    app.bikeConnected = false;
    app.maintenanceInterval.cancel();
    await app.stop().catch(() => {});
    destroyTestApp(app);
  }
  t.end();
});

test('App.maintainConnections() stops a vanished ANT+ stick and reopens it when it returns', async t => {
  const app = createTestApp({
    antEnabled: true,
    heartRateEnabled: false,
    detectAdapters: () => ({adapters: ['hci0']}),
  });
  app.logger = {log() {}, warn() {}, error() {}};
  let available = true;
  let probePresent = true;
  let opens = 0;
  let closes = 0;
  app.antStick = {
    is_present: () => available,
    probePresence: () => probePresent,
    open: () => { opens += 1; return true; },
    on() {},
    close() { closes += 1; },
  };
  app.antServer = {
    isRunning: true,
    start() { this.isRunning = true; },
    stop() { this.isRunning = false; },
  };
  app.antStickClosed = false;
  app.bikeConnected = true;
  app.serverStarted = true;
  app.server = {entries: [{server: {state: 'started'}}], degraded: false};
  app.lastAdapterProbeAt = Date.now();
  try {
    probePresent = false;
    app.lastAntPresenceCheck = 0;
    await app.maintainConnections();
    t.equal(app.antServer.isRunning, false, 'vanished stick stops ANT+ output');
    t.equal(closes, 1, 'vanished stick is closed');
    t.equal(app.antStickClosed, true, 'stick close is recorded');

    available = false;
    app.lastAntPresenceCheck = 0;
    await app.maintainConnections();
    t.equal(opens, 0, 'missing hardware is not reopened');

    available = true;
    probePresent = true;
    app.lastAntPresenceCheck = 0;
    await app.maintainConnections();
    t.equal(opens, 1, 'stick returning mid-ride is reopened');
    app.onAntStickStartup();
    t.equal(app.antServer.isRunning, true, 'reopened stick resumes ANT+ output');
  } finally {
    app.bikeConnected = false;
    app.maintenanceInterval.cancel();
    await app.stop().catch(() => {});
    destroyTestApp(app);
  }
  t.end();
});

test('App.maintainConnections() waits for a pending ANT+ stick close before reopening', async t => {
  const app = createTestApp({
    antEnabled: true,
    heartRateEnabled: false,
    detectAdapters: () => ({adapters: ['hci0']}),
  });
  app.logger = {log() {}, warn() {}, error() {}};
  let opens = 0;
  let releaseClose;
  app.antStick = {
    is_present: () => true,
    open: () => { opens += 1; return true; },
    on() {},
    close() {},
  };
  app.antServer = {
    isRunning: false,
    start() {},
    stop() {},
  };
  app.antStickReleasePromise = new Promise(resolve => { releaseClose = resolve; });
  app.bikeConnected = true;
  app.serverStarted = true;
  app.server = {entries: [{server: {state: 'started'}}], degraded: false};
  app.lastAdapterProbeAt = Date.now();
  try {
    app.lastAntPresenceCheck = 0;
    await app.maintainConnections();
    t.equal(opens, 0, 'no open attempt while the old stick close is pending');
    t.equal(app.antStartQueued, false, 'maintenance does not queue a competing start');
  } finally {
    releaseClose();
    await new Promise(resolve => setImmediate(resolve));
    app.antStickReleasePromise = null;
    app.bikeConnected = false;
    app.maintenanceInterval.cancel();
    await app.stop().catch(() => {});
    destroyTestApp(app);
  }
  t.end();
});

test('App.maintainAntOutput() closes and retries a stick whose startup never completes', async t => {
  const clock = sinon.useFakeTimers({now: 1700000000000});
  const app = createTestApp({antEnabled: true, heartRateEnabled: false});
  const warnings = [];
  let opens = 0;
  let closes = 0;
  let stops = 0;
  app.logger = {
    log: () => {},
    warn: (...args) => warnings.push(args.join(' ')),
    error: () => {},
  };
  app.antStick = {
    opened: false,
    is_present: () => true,
    open() {
      opens += 1;
      this.opened = true;
      return true;
    },
    on() {},
    close() {
      closes += 1;
      this.opened = false;
    },
  };
  app.antServer = {
    isRunning: false,
    start() { this.isRunning = true; },
    stop() {
      stops += 1;
      this.isRunning = false;
    },
  };
  try {
    app.startAnt();
    t.equal(opens, 1, 'initial open succeeds');
    t.equal(app.antStartPending, true, 'startup is pending');
    clock.tick(14999);
    await app.maintainAntOutput();
    t.equal(closes, 0, 'stick stays open before the 15s startup timeout');
    clock.tick(1);
    await app.maintainAntOutput();
    t.equal(closes, 1, 'startup timeout closes the stick');
    t.equal(stops, 1, 'server stop is called during timeout cleanup');
    t.equal(app.antStartPending, false, 'pending startup is cleared');
    t.equal(app.antStartPendingSince, 0, 'pending timestamp is cleared');
    t.equal(warnings.filter(line => line.includes('did not finish starting')).length, 1, 'timeout warning logged');
    t.equal(app.antNextRetryAt, 1700000000000 + 15000 + 10000, 'first retry is scheduled after the initial 10s backoff');

    await app.maintainAntOutput();
    t.equal(opens, 1, 'no retry before backoff expires');
    clock.tick(9999);
    await app.maintainAntOutput();
    t.equal(opens, 1, 'still waiting one millisecond before retry');
    clock.tick(1);
    await app.maintainAntOutput();
    t.equal(opens, 2, 'stick is reopened after backoff expires');
    t.equal(app.antStartPending, true, 'second startup is pending');
    app.onAntStickStartup();
    t.equal(app.antServer.isRunning, true, 'startup resumes ANT+ output');
    t.equal(app.antRetryDelayMs, 10000, 'successful startup resets retry delay');
    t.equal(app.antNextRetryAt, 0, 'successful startup clears retry deadline');
  } finally {
    app.antEnabled = false;
    clock.restore();
    await app.stop().catch(() => {});
    destroyTestApp(app);
  }
  t.end();
});

test('App.maintainAntOutput() closes an open wrapper before attempting a reopen', async t => {
  const clock = sinon.useFakeTimers({now: 1700000000000});
  const app = createTestApp({antEnabled: true, heartRateEnabled: false});
  let opens = 0;
  let closes = 0;
  let startAntCalls = 0;
  app.logger = {log() {}, warn() {}, error() {}};
  app.antStick = {
    opened: true,
    is_present: () => true,
    open() {
      opens += 1;
      this.opened = true;
      return true;
    },
    on() {},
    close() {
      closes += 1;
      this.opened = false;
    },
  };
  app.antStickClosed = false;
  app.antServer = {
    isRunning: false,
    start() { this.isRunning = true; },
    stop() { this.isRunning = false; },
  };
  const realStartAnt = app.startAnt.bind(app);
  app.startAnt = () => {
    startAntCalls += 1;
    return realStartAnt();
  };
  try {
    await app.maintainAntOutput();
    t.equal(closes, 1, 'open wrapper is closed when the server is not running');
    t.equal(startAntCalls, 0, 'startAnt is never called while the wrapper is open');
    t.equal(opens, 0, 'no reopen happens in the same tick');
    t.equal(app.antStick.opened, false, 'wrapper reports closed');

    clock.tick(10000);
    await app.maintainAntOutput();
    t.equal(startAntCalls, 1, 'next maintenance tick reopens the closed wrapper');
    t.equal(opens, 1, 'fresh open is attempted');
    t.equal(app.antStartPending, true, 'startup is pending after reopen');
  } finally {
    app.antEnabled = false;
    clock.restore();
    await app.stop().catch(() => {});
    destroyTestApp(app);
  }
  t.end();
});

test('App.startAnt() retries failed opens with capped exponential backoff and throttled logs', async t => {
  const clock = sinon.useFakeTimers({now: 1700000000000});
  const app = createTestApp({antEnabled: true, heartRateEnabled: false});
  const errors = [];
  const warnings = [];
  const openTimes = [];
  let opens = 0;
  let shouldOpen = false;
  app.logger = {
    log: () => {},
    warn: (...args) => warnings.push(args.join(' ')),
    error: (...args) => errors.push(args.join(' ')),
  };
  app.antStick = {
    opened: false,
    is_present: () => true,
    open() {
      opens += 1;
      openTimes.push(Date.now());
      this.opened = shouldOpen;
      return shouldOpen;
    },
    on() {},
    close() { this.opened = false; },
  };
  app.antServer = {
    isRunning: false,
    start() { this.isRunning = true; },
    stop() { this.isRunning = false; },
  };
  try {
    app.startAnt();
    t.equal(opens, 1, 'first open fails');
    t.equal(errors.filter(line => line.includes('failed to open ANT+ stick')).length, 1,
      'first open failure is logged in full');
    t.equal(app.antNextRetryAt, Date.now() + 10000, 'first retry scheduled after 10s');
    t.equal(app.antRetryDelayMs, 20000, 'delay doubles after the first failure');

    const expectedGaps = [10000, 20000, 40000, 80000, 160000, 300000, 300000];
    for (const gap of expectedGaps) {
      const before = opens;
      clock.tick(gap - 1);
      await app.maintainAntOutput();
      t.equal(opens, before, `no retry before ${gap}ms`);
      clock.tick(1);
      await app.maintainAntOutput();
      t.equal(opens, before + 1, `retry attempted after ${gap}ms`);
    }
    const actualGaps = openTimes.slice(1).map((time, index) => time - openTimes[index]);
    t.deepEqual(actualGaps, expectedGaps, 'retry gaps grow 10s, 20s, 40s ... capped at 5 minutes');
    t.equal(app.antRetryDelayMs, 300000, 'backoff remains capped at 5 minutes');
    t.equal(errors.filter(line => line.includes('failed to open ANT+ stick')).length, 1,
      'repeated open failures are not logged every attempt');
    t.equal(warnings.filter(line => line.includes('ANT+ still unavailable')).length, 1,
      'a single 10-minute summary is logged during the long retry loop');

    shouldOpen = true;
    clock.tick(300000);
    await app.maintainAntOutput();
    t.equal(opens, expectedGaps.length + 2, 'retry opens the stick once it starts succeeding');
    app.onAntStickStartup();
    t.equal(app.antRetryDelayMs, 10000, 'successful startup resets backoff delay');
    t.equal(app.antNextRetryAt, 0, 'successful startup clears retry deadline');
    t.equal(app.antFailureCount, 0, 'successful startup clears failure count');

    app.stopAnt();
    shouldOpen = false;
    const failureTime = Date.now();
    app.startAnt();
    t.equal(app.antNextRetryAt, failureTime + 10000, 'failure after success starts again from 10s');
  } finally {
    app.antEnabled = false;
    clock.restore();
    await app.stop().catch(() => {});
    destroyTestApp(app);
  }
  t.end();
});

test('App.run() tries a fresh ANT+ start immediately even while backoff is active', async t => {
  const app = createTestApp({antEnabled: true, heartRateEnabled: false});
  let opens = 0;
  let opensDuringRide = 0;
  let pendingDuringRide = false;
  app.logger = {log() {}, warn() {}, error() {}};
  app.antStick = {
    opened: false,
    is_present: () => true,
    open() {
      opens += 1;
      this.opened = true;
      return true;
    },
    on() {},
    close() { this.opened = false; },
  };
  app.antServer = {
    isRunning: false,
    start() { this.isRunning = true; },
    stop() { this.isRunning = false; },
  };
  app.antNextRetryAt = Date.now() + 300000;
  app.antRetryDelayMs = 300000;
  app.antFailureCount = 3;
  app.createBikeClient = async () => {
    const bike = new EventEmitter();
    bike.address = 'AA:BB:CC:DD:EE:FF';
    bike.connect = async () => {};
    bike.disconnect = async () => {};
    return bike;
  };
  app.attachNobleDiagnostics = () => {};
  app.ensureBluetoothPoweredOn = async () => {};
  app.ensureServerStarted = async () => {};
  app.startOptionalSensors = async () => {};
  app.waitForRestartSignal = async () => {
    opensDuringRide = opens;
    pendingDuringRide = app.antStartPending;
    app.keepRunning = false;
  };
  try {
    await app.run();
    t.equal(opens, 1, 'fresh bike connection immediately attempts startAnt');
    t.equal(opensDuringRide, 1, 'open happens while the ride is connected, before teardown');
    t.equal(pendingDuringRide, true, 'immediate attempt waits for the startup event');
  } finally {
    app.antEnabled = false;
    app.bikeConnected = false;
    app.maintenanceInterval.cancel();
    await app.stop().catch(() => {});
    destroyTestApp(app);
  }
  t.end();
});

test('App.logRadioMap() reports bike/advertise/hr/ant assignments in one line', (t) => {
  const app = createTestApp();
  const logs = [];
  try {
    app.logger = {
      log: (...args) => logs.push(args.join(' ')),
      warn() {},
      error() {},
    };
    app.opts.bikeAdapter = 'hci0';
    app.serverAdapters = ['hci1'];
    app.hrClient = null;
    app.antEnabled = true;
    app.antStick = { is_present: () => true };

    app.logRadioMap();

    const line = logs.find(entry => entry.includes('[gym-app] radio map:'));
    t.ok(line, 'radio map log line emitted');
    t.ok(line.includes('bike-scan=hci0'), 'bike adapter included');
    t.ok(line.includes('ble-advertise=hci1'), 'advertising adapter included');
    t.ok(line.includes('hr-scan=disabled'), 'hr role included');
    t.ok(line.includes('ant=enabled-stick-present'), 'ant role included');
  } finally {
    destroyTestApp(app);
  }

  t.end();
});

test('adapter role detection prefers onboard/non-USB for bike and USB for BLE server', (t) => {
  const roles = chooseAdapterRoles([
    { name: 'hci0', type: 'unknown' },
    { name: 'hci1', type: 'usb' },
  ]);

  t.equal(roles.bikeAdapter, 'hci0', 'unknown non-USB adapter is treated as the onboard bike radio');
  t.equal(roles.serverAdapter, 'hci1', 'USB adapter is selected for BLE advertising');
  t.equal(roles.multiAdapter, true, 'two HCIs enable multi-adapter mode');
  t.deepEqual(roles.adapters, ['hci0', 'hci1'], 'detected adapter names are preserved');
  t.end();
});

test('CLI adapter options stay unset so hardware detection can split dual radios', (t) => {
  t.equal(cliOptions['bike-adapter'].default, undefined, 'bike adapter has no yargs default');
  t.equal(cliOptions['server-adapter'].default, undefined, 'server adapter has no yargs default');
  t.equal(cliOptions['sensor-connect-timeout'].default, 8, 'optional speed/cadence sensor scan window defaults to 8 seconds');
  t.end();
});

test('resolveAntOptions gives explicit CLI flags precedence over JSON and auto mode', (t) => {
  t.deepEqual(resolveAntOptions({
    antEnabled: false,
    antPlus: true,
    antAuto: true,
    providedOptions: new Set(['antEnabled', 'antPlus']),
  }), {antAuto: true, antEnabled: false, antEnabledExplicit: true}, '--ant-enabled wins when both CLI spellings are present');

  t.deepEqual(resolveAntOptions({
    antEnabled: false,
    antPlus: true,
    antAuto: false,
    providedOptions: new Set(['antPlus']),
  }), {antAuto: false, antEnabled: true, antEnabledExplicit: true}, 'legacy --ant-plus still overrides JSON');

  t.deepEqual(resolveAntOptions({
    antEnabled: false,
    antAuto: true,
  }), {antAuto: true, antEnabled: false, antEnabledExplicit: false}, 'JSON antEnabled overrides automatic detection');

  t.deepEqual(resolveAntOptions({
    antAuto: false,
  }), {antAuto: false, antEnabled: false, antEnabledExplicit: false}, 'auto mode supplies the fallback when no explicit value exists');
  t.end();
});

test('resolveServerAdapters keeps Pi Zero bike radio out of advertising by default', (t) => {
  const adapters = resolveServerAdapters({
    bikeAdapter: 'hci0',
    serverAdapter: 'hci0',
    detectedAdapters: ['hci0', 'hci1'],
  }, { capable: false });

  t.deepEqual(adapters, ['hci1'], 'uses only the non-bike adapter when single-radio multi-role is not trusted');
  t.end();
});

test('resolveServerAdapters mirrors to bike radio only on multi-role-capable boards', (t) => {
  const adapters = resolveServerAdapters({
    bikeAdapter: 'hci0',
    serverAdapter: 'hci0',
    detectedAdapters: ['hci0', 'hci1'],
  }, { capable: true });

  t.deepEqual(adapters, ['hci1', 'hci0'], 'adds bike adapter mirror only when hardware is whitelisted');
  t.end();
});

test('resolveServerAdapters keeps an explicitly pinned single server adapter without mirroring', t => {
  const adapters = resolveServerAdapters({
    bikeAdapter: 'hci0',
    serverAdapter: 'hci1',
    serverAdapterExplicit: true,
    bleMultiOutput: true,
    detectedAdapters: ['hci0', 'hci1'],
  }, { capable: true });
  t.deepEqual(adapters, ['hci1'], 'explicit --server-adapter advertises only on that adapter');
  t.end();
});

test('App constructor preserves detected USB server adapter instead of restoring hci0', (t) => {
  const noble = new EventEmitter();
  noble.state = 'poweredOn';
  const healthMonitor = {
    on() {},
    stop() {},
    recordMetric() {},
  };

  const app = new App({
    noble,
    antEnabled: false,
    healthMonitor,
    bikeAdapter: 'hci0',
    serverAdapter: 'hci0',
    detectedAdapters: ['hci0', 'hci1'],
    multiRoleInfo: TEST_MULTI_ROLE_INFO,
  });

  try {
    t.deepEqual(app.serverAdapters, ['hci1'], 'BLE advertising stays on the USB adapter');
    t.equal(app.opts.serverAdapter, 'hci1', 'primary server adapter follows the resolved list');
    t.notEqual(process.env.NOBLE_MULTI_ROLE, '1', 'multi-role is not enabled on the Pi Zero-style split');
  } finally {
    destroyTestApp(app);
  }

  t.end();
});

test('App.run() gives an autodetect fallback its own connection budget', async t => {
  const noble = Object.assign(new EventEmitter(), {
    state: 'poweredOn',
    async startScanningAsync() {},
    stopScanning() {},
  });
  let connected = 0;
  const app = createTestApp({
    noble, bike: 'autodetect', defaultBike: 'keiser', bikeConnectTimeout: 0.03,
    heartRateEnabled: false, speedSensorEnabled: false, cadenceSensorEnabled: false,
    createBikeClient: async (options, radio) => {
      const bike = await createBikeClient(options, radio);
      bike.connect = async () => {
        await new Promise(resolve => setTimeout(resolve, 15));
        connected += 1;
      };
      return bike;
    },
  });
  app.logger = {log() {}, warn() {}, error() {}};
  app.ensureServerStarted = async () => { app.keepRunning = false; };
  try {
    await app.run();
    t.equal(connected, 1, 'fallback connects after the whole autodetect window expires');
  } finally {
    await app.stop();
    destroyTestApp(app);
  }
  t.end();
});

test('App.stop() cancels startup and disposes a late-created bike', async t => {
  const app = createTestApp();
  let complete;
  let disconnected = 0;
  const result = app.raceConnectWatchdog(new Promise(resolve => { complete = resolve; }), {discovery: true})
    .then(() => null, error => error);
  try {
    await app.stop();
    t.ok(await result, 'stopping rejects the outstanding startup wait');
    complete({async disconnect() { disconnected += 1; }});
    await new Promise(resolve => setImmediate(resolve));
    t.equal(disconnected, 1, 'late discovery is released instead of connecting after shutdown');
    t.equal(app.startupCancellations.size, 0, 'startup listeners are released');
  } finally {
    destroyTestApp(app);
  }
  t.end();
});

test('App.stop() cancels initial radio readiness without reopening the adapter', async t => {
  const app = createTestApp();
  app.noble.state = 'poweredOff';
  app.attachNobleDiagnostics = () => {};
  app.isAdapterUp = () => false;
  app.getFallbackAdapters = () => [];
  let reopened = 0;
  app.reinitializeNoble = async () => { reopened += 1; };
  const running = app.run();
  await new Promise(resolve => setImmediate(resolve));
  try {
    await app.stop();
    await running;
    t.equal(reopened, 0, 'a cancelled readiness wait never reopens a radio');
    t.equal(app.noble.listenerCount('stateChange'), 0, 'removes the readiness listener');
    t.equal(app.startupCancellations.size, 0, 'clears startup cancellation handles');
  } finally {
    destroyTestApp(app);
  }
  t.end();
});

test('App.run() replaces the radio after an unconfirmed connection cancellation', async t => {
  let attempts = 0;
  let resets = 0;
  let staleDisconnects = 0;
  const app = createTestApp({minimumRetryDelayMs: 0, connectionRetryDelay: 0});
  app.createBikeClient = async () => {
    const attempt = ++attempts;
    return Object.assign(new EventEmitter(), {
      async connect() {
        if (attempt === 1) throw Object.assign(new Error('cancel unconfirmed'), {code: 'BLE_CONNECTION_CLEANUP_FAILED'});
      },
      async disconnect() { if (attempt === 1) staleDisconnects += 1; },
    });
  };
  app.reinitializeNoble = async () => { resets += 1; };
  app.ensureServerStarted = async () => { app.keepRunning = false; };
  app.logger = {log() {}, warn() {}, error() {}};
  try {
    await app.run();
    t.equal(resets, 1, 'reopens the binding instead of reusing the stuck pending queue');
    t.equal(staleDisconnects, 0, 'does not wait on an invalid old disconnect');
  } finally {
    await app.stop();
    destroyTestApp(app);
  }
  t.end();
});

test('App.onPedalStroke() converts simulated milliseconds into seconds for CSC integration', (t) => {
  const app = createTestApp({bike: 'bot'});
  try {
    app.simulation.mirrorCadence(120); // Set the cadence without arming the real pedal timer.
    app.onPedalStroke(1000); // First stroke: dt is zero by definition.
    const crankBefore = app.kinematics.crankRevolutions;
    const wheelBefore = app.kinematics.wheelRevolutions;

    app.onPedalStroke(1030); // 30 ms later at 120 rpm => 0.06 crank revolutions.

    const crankDelta = app.kinematics.crankRevolutions - crankBefore;
    const wheelDelta = app.kinematics.wheelRevolutions - wheelBefore;

    t.ok(
      Math.abs(crankDelta - 0.06) < 1e-9,
      `30 ms at 120 rpm adds 0.06 crank revolutions (got ${crankDelta})`
    );
    t.ok(wheelDelta > 0 && wheelDelta < 1, `wheel delta stays sub-revolution (got ${wheelDelta})`);
  } finally {
    app.pingInterval.cancel();
    destroyTestApp(app);
  }

  t.end();
});

test('App.integrateKinematics() events reproduce a steady speed and cadence despite jittery sample timing', (t) => {
  const app = createTestApp();
  try {
    const speed = 30 / 3.6; // 30 km/h in m/s, held constant.
    const kmhPerRevolution = app.speedOptions.circumferenceM * 3.6;
    // Irregular arrival gaps model BLE notification jitter around ~1 s.
    const gaps = [1.0, 0.93, 1.12, 0.87, 1.05, 0.98, 1.21, 0.79, 1.0, 1.1];
    let time = 1000;
    app.integrateKinematics(90, speed, time);
    const wheels = [{...app.wheel}];
    const cranks = [{...app.crank}];
    for (const gap of gaps) {
      time += gap;
      app.integrateKinematics(90, speed, time);
      wheels.push({...app.wheel});
      cranks.push({...app.crank});
    }
    const speeds = receiverReadings(wheels, kmhPerRevolution);
    const cadences = receiverReadings(cranks, 60);
    // The first sample only establishes the first real event; every later one decodes.
    t.equal(speeds.length, gaps.length - 1, 'every later ~1 s sample produces a speed reading');
    t.equal(cadences.length, gaps.length - 1, 'every later ~1 s sample produces a cadence reading');
    for (const kmh of speeds) {
      t.ok(Math.abs(kmh - 30) < 0.01, `receiver speed stays at 30 km/h (got ${kmh.toFixed(3)})`);
    }
    for (const rpm of cadences) {
      t.ok(Math.abs(rpm - 90) < 0.01, `receiver cadence stays at 90 rpm (got ${rpm.toFixed(3)})`);
    }
    t.ok(app.wheel.timestamp <= app.kinematics.timeline, 'wheel event never lands in the future');
    t.ok(app.crank.timestamp <= app.kinematics.timeline, 'crank event never lands in the future');
  } finally {
    destroyTestApp(app);
  }

  t.end();
});

test('App.integrateKinematics() decodes a steady 90 rpm with one-second samples (no 60/120 alternation)', (t) => {
  const app = createTestApp();
  try {
    // 90 rpm is 1.5 rev/s, so whole-revolution counts alternate +1/+2 per sample.
    const cranks = [];
    for (let time = 2000; time <= 2012; time += 1) {
      app.integrateKinematics(90, 0, time);
      cranks.push({...app.crank});
    }
    const cadences = receiverReadings(cranks, 60);
    t.ok(cadences.length >= 10, `cadence readings decoded (got ${cadences.length})`);
    for (const rpm of cadences) {
      t.ok(Math.abs(rpm - 90) < 0.01, `receiver cadence stays at 90 rpm (got ${rpm.toFixed(3)})`);
    }
  } finally {
    destroyTestApp(app);
  }

  t.end();
});

test('App.integrateKinematics() survives backward and forward clock steps in its input', (t) => {
  const app = createTestApp();
  try {
    const speed = 30 / 3.6;
    const kmhPerRevolution = app.speedOptions.circumferenceM * 3.6;
    // Steady riding, a 5 s backward step, more riding, then a one-hour forward step.
    const times = [1000, 1001, 1002, 1003, 1004, 1005, 1001, 1002, 1003, 1004, 1005, 1006, 4606, 4607, 4608];
    const wheels = [];
    const cranks = [];
    for (const time of times) {
      app.integrateKinematics(90, speed, time);
      wheels.push({...app.wheel});
      cranks.push({...app.crank});
    }
    for (let i = 1; i < wheels.length; i++) {
      t.ok(wheels[i].timestamp >= wheels[i - 1].timestamp, `wheel event time never moves backwards (sample ${i})`);
      t.ok(cranks[i].timestamp >= cranks[i - 1].timestamp, `crank event time never moves backwards (sample ${i})`);
    }
    const speeds = receiverReadings(wheels, kmhPerRevolution);
    const cadences = receiverReadings(cranks, 60);
    t.ok(speeds.length >= 10, `speed readings decoded across the steps (got ${speeds.length})`);
    for (const kmh of speeds) {
      t.ok(Math.abs(kmh - 30) < 0.01, `no speed spike across clock steps (got ${kmh.toFixed(3)} km/h)`);
    }
    for (const rpm of cadences) {
      t.ok(Math.abs(rpm - 90) < 0.01, `no cadence spike across clock steps (got ${rpm.toFixed(3)} rpm)`);
    }
  } finally {
    destroyTestApp(app);
  }

  t.end();
});

test('App.onBikeStats() revolution timing ignores system (wall) clock steps', (t) => {
  const clock = sinon.useFakeTimers({now: 1700000000000});
  let monotonic = 500; // Injected never-stepped clock (seconds).
  const app = createTestApp({monotonicNow: () => monotonic});
  try {
    const speed = 30 / 3.6;
    const kmhPerRevolution = app.speedOptions.circumferenceM * 3.6;
    const wheels = [];
    for (let i = 0; i < 12; i++) {
      if (i === 6) {
        clock.advanceTo(Date.now() - 5000); // The system clock steps back 5 s mid-ride.
      }
      monotonic += 1;
      app.onBikeStats({power: 200, cadence: 90, speed});
      wheels.push({...app.wheel});
    }
    const speeds = receiverReadings(wheels, kmhPerRevolution);
    t.ok(speeds.length >= 9, `speed readings decoded across the step (got ${speeds.length})`);
    for (const kmh of speeds) {
      t.ok(Math.abs(kmh - 30) < 0.01, `wall clock step does not disturb speed (got ${kmh.toFixed(3)} km/h)`);
    }
  } finally {
    app.pingInterval.cancel();
    clock.restore();
    destroyTestApp(app);
  }

  t.end();
});

test('App.integrateKinematics() clamps an absurd timestamp gap instead of exploding the counters', (t) => {
  const app = createTestApp();
  try {
    app.integrateKinematics(120, 5, 0);
    const crankBefore = app.kinematics.crankRevolutions;

    app.integrateKinematics(120, 5, 1e6); // A millisecond value (or a suspend) leaking into the seconds contract.

    const crankDelta = app.kinematics.crankRevolutions - crankBefore;
    t.ok(crankDelta <= 60, `clamped dt keeps the crank delta sane (got ${crankDelta})`);
    t.ok(crankDelta > 0, 'clamped dt still advances the counters');
  } finally {
    destroyTestApp(app);
  }

  t.end();
});

test('App.onBikeStats() mirrors real-bike cadence without arming the pedal emitter', (t) => {
  const clock = sinon.useFakeTimers();
  const app = createTestApp();
  let pedals = 0;
  try {
    app.simulation.on('pedal', () => {
      pedals += 1;
    });

    app.onBikeStats({power: 200, cadence: 90, speed: 6});

    t.equal(app.simulation.cadence, 90, 'simulation mirrors the bike cadence');
    t.equal(pedals, 0, 'receiving stats emits no synthetic pedal stroke');
    t.equal(app.simulation._timeoutId, null, 'no pedal timer is scheduled for real bike telemetry');

    clock.tick(5000);
    t.equal(pedals, 0, 'no pedal stroke fires while the real bike keeps reporting stats');
  } finally {
    app.pingInterval.cancel();
    clock.restore();
    destroyTestApp(app);
  }

  t.end();
});

test('App.onBikeStats() keeps the synthetic pedal emitter alive in bot mode', (t) => {
  const clock = sinon.useFakeTimers();
  const app = createTestApp({bike: 'bot'});
  let pedals = 0;
  try {
    app.simulation.on('pedal', () => {
      pedals += 1;
    });

    app.onBikeStats({power: 150, cadence: 120, speed: 5});
    clock.tick(600);

    t.ok(pedals > 0, 'bot mode still emits synthetic pedal strokes');
  } finally {
    app.pingInterval.cancel();
    clock.restore();
    destroyTestApp(app);
  }

  t.end();
});

test('App.stop() cancels the pending synthetic pedal timer', async (t) => {
  const clock = sinon.useFakeTimers();
  const app = createTestApp({bike: 'bot'});
  let pedals = 0;
  try {
    app.simulation.on('pedal', () => {
      pedals += 1;
    });
    app.onBikeStats({power: 150, cadence: 120, speed: 5});
    clock.tick(600);
    t.ok(pedals > 0, 'pedal strokes are running before shutdown');
    const pedalsBeforeStop = pedals;

    await app.stop();
    clock.tick(10000);

    t.equal(pedals, pedalsBeforeStop, 'no pedal stroke fires after app.stop()');
    t.equal(app.simulation.stopped, true, 'the simulation is latched off');
  } finally {
    clock.restore();
    destroyTestApp(app);
  }
});

test('App.onBikeDisconnect() cancels the synthetic pedal timer', (t) => {
  const clock = sinon.useFakeTimers();
  const app = createTestApp({bike: 'bot'});
  let pedals = 0;
  try {
    app.stopServerAdvertising = async () => {};
    app.simulation.on('pedal', () => {
      pedals += 1;
    });
    app.onBikeStats({power: 150, cadence: 120, speed: 5});
    clock.tick(600);
    t.ok(pedals > 0, 'pedal strokes are running before the disconnect');

    app.onBikeDisconnect({address: 'AA:BB:CC:DD:EE:FF'});
    const pedalsAfterDisconnect = pedals;
    clock.tick(10000);

    t.equal(pedals, pedalsAfterDisconnect, 'no pedal stroke fires after a bike disconnect');
    t.equal(app.simulation.stopped, true, 'the simulation is latched off after disconnect');
  } finally {
    app.pingInterval.cancel();
    clock.restore();
    destroyTestApp(app);
  }

  t.end();
});


test('App.connectHeartRateSensor() keeps the client and retries without a bike cycle', async t => {
  const app = new App({noble: new EventEmitter(), bike: 'bot', antEnabled: false, heartRateEnabled: false,
    multiRoleInfo: TEST_MULTI_ROLE_INFO,
    healthMonitor: {on() {}, stop() {}}, detectAdapters: () => ({adapters: []})});
  app.logger = {log() {}, warn() {}, error() {}};
  let connectCalls = 0;
  let disconnectCalls = 0;
  app.hrClient = {
    connected: false,
    connecting: false,
    isScanning: false,
    connect: async () => { connectCalls += 1; throw new Error('radio denied scan'); },
    disconnect: async () => { disconnectCalls += 1; },
  };
  try {
    await app.connectHeartRateSensor();
    t.equal(connectCalls, 1, 'the failing discovery is attempted once');
    t.equal(disconnectCalls, 1, 'the failed client is reset');
    t.ok(app.hrClient, 'the client is kept instead of being disabled');
    t.ok(app.hrRetryAt > Date.now() - 1000, 'a retry is scheduled');

    app.bikeConnected = true;
    app.serverStarted = true;
    app.server = {recover: async () => true};
    await app.maintainConnections();
    t.equal(connectCalls, 1, 'maintenance honours the retry window');

    app.hrRetryAt = 0;
    await app.maintainConnections();
    t.equal(connectCalls, 2, 'maintenance retries once the window expires');
  } finally {
    app.hrClient = null;
    app.server = null;
    await app.stop().catch(() => {});
  }
  t.end();
});

test('App.refreshRadioRoles() adopts a USB adapter that appeared after boot', async t => {
  const app = new App({
    noble: new EventEmitter(), bike: 'bot', antEnabled: false, heartRateEnabled: false,
    bikeAdapter: 'hci0', serverAdapter: 'hci0',
    detectedAdapters: ['hci0'], // Derived list at startup; no explicit serverAdapters list.
    multiRoleInfo: TEST_MULTI_ROLE_INFO,
    healthMonitor: {on() {}, stop() {}},
    detectAdapters: () => ({adapters: ['hci0', 'hci1']}),
  });
  app.logger = {log() {}, warn() {}, error() {}};
  try {
    t.deepEqual(app.serverAdapters, ['hci0'], 'starts on the only adapter present at boot');
    t.equal(app.serverAdaptersExplicit, false, 'the startup list was derived');
    const changed = await app.refreshRadioRoles({reason: 'test', force: true});
    t.equal(changed, true, 'the new adapter changes the resolved roles');
    t.equal(app.serverAdapters[0], 'hci1', 'the USB radio becomes the primary advertising adapter');
    t.equal(app.opts.serverAdapter, 'hci1', 'the primary server adapter follows the resolved roles');
    t.equal(await app.refreshRadioRoles({reason: 'test', force: true}), false, 'an unchanged set is not re-applied');
  } finally {
    await app.stop().catch(() => {});
  }
  t.end();
});

test('App.refreshRadioRoles() keeps an explicitly configured adapter', async t => {
  const app = new App({
    noble: new EventEmitter(), bike: 'bot', antEnabled: false, heartRateEnabled: false,
    bikeAdapter: 'hci0', serverAdapter: 'hci0',
    serverAdapterExplicit: true,
    detectedAdapters: ['hci0'],
    multiRoleInfo: TEST_MULTI_ROLE_INFO,
    healthMonitor: {on() {}, stop() {}},
    detectAdapters: () => ({adapters: ['hci0', 'hci1']}),
  });
  app.logger = {log() {}, warn() {}, error() {}};
  try {
    t.deepEqual(app.serverAdapters, ['hci0'], 'starts on the configured adapter');
    const changed = await app.refreshRadioRoles({reason: 'test', force: true});
    t.equal(changed, false, 'a user-selected adapter is never overridden by hotplug');
    t.deepEqual(app.serverAdapters, ['hci0'], 'the configured adapter stays even after a USB dongle appears');
  } finally {
    await app.stop().catch(() => {});
  }
  t.end();
});

test('App.refreshRadioRoles() moves derived advertising off a removed adapter', async t => {
  let detected = ['hci0', 'hci1'];
  const app = new App({
    noble: new EventEmitter(), bike: 'bot', antEnabled: false, heartRateEnabled: false,
    bikeAdapter: 'hci0', serverAdapter: 'hci0',
    detectedAdapters: ['hci0', 'hci1'],
    multiRoleInfo: TEST_MULTI_ROLE_INFO,
    healthMonitor: {on() {}, stop() {}},
    detectAdapters: () => ({adapters: detected}),
  });
  app.logger = {log() {}, warn() {}, error() {}};
  try {
    t.deepEqual(app.serverAdapters, ['hci1'], 'starts advertising on the USB radio');
    detected = ['hci0']; // The USB dongle is unplugged.
    const changed = await app.refreshRadioRoles({reason: 'test', force: true});
    t.equal(changed, true, 'removal of the derived advertising adapter is a role change');
    t.deepEqual(app.serverAdapters, ['hci0'], 'advertising moves to the surviving radio');
    t.equal(app.opts.serverAdapter, 'hci0', 'the primary adapter follows the surviving radio');
  } finally {
    await app.stop().catch(() => {});
  }
  t.end();
});

test('App.refreshRadioRoles() recomputes a serverAdapters list derived by the CLI', async t => {
  let detected = ['hci0', 'hci1'];
  const app = new App({
    noble: new EventEmitter(), bike: 'bot', antEnabled: false, heartRateEnabled: false,
    bikeAdapter: 'hci0', serverAdapter: 'hci1', serverAdapters: ['hci1', 'hci0'],
    serverAdaptersExplicit: false,
    multiRoleInfo: TEST_MULTI_ROLE_INFO,
    healthMonitor: {on() {}, stop() {}},
    detectAdapters: () => ({adapters: detected}),
  });
  app.logger = {log() {}, warn() {}, error() {}};
  try {
    t.equal(app.serverAdaptersExplicit, false, 'CLI-derived adapter list is not marked explicit');
    detected = ['hci0']; // USB dongle removed
    const changed = await app.refreshRadioRoles({reason: 'test', force: true});
    t.equal(changed, true, 'removing the derived USB advertising adapter changes roles');
    t.deepEqual(app.serverAdapters, ['hci0'], 'derived output list moves to the surviving radio');
    t.equal(app.opts.serverAdapter, 'hci0', 'primary server adapter follows the surviving radio');
  } finally {
    await app.stop().catch(() => {});
  }
  t.end();
});

test('App.refreshRadioRoles() keeps a user-supplied serverAdapters list sticky', async t => {
  const app = new App({
    noble: new EventEmitter(), bike: 'bot', antEnabled: false, heartRateEnabled: false,
    bikeAdapter: 'hci0', serverAdapter: 'hci0', serverAdapters: ['hci0'],
    detectedAdapters: ['hci0'],
    multiRoleInfo: TEST_MULTI_ROLE_INFO,
    healthMonitor: {on() {}, stop() {}},
    detectAdapters: () => ({adapters: ['hci0', 'hci1']}),
  });
  app.logger = {log() {}, warn() {}, error() {}};
  try {
    t.equal(app.serverAdaptersExplicit, true, 'an explicit list is marked sticky');
    t.deepEqual(app.serverAdapters, ['hci0'], 'starts with the explicit list');
    const changed = await app.refreshRadioRoles({reason: 'test', force: true});
    t.equal(changed, false, 'hotplug does not replace an explicit list');
    t.deepEqual(app.serverAdapters, ['hci0'], 'the explicit list is not recomputed');
  } finally {
    await app.stop().catch(() => {});
  }
  t.end();
});

test('App.startAdvertisingForRide() logs through the real Logger and keeps the bike connected', async t => {
  const app = new App({
    noble: new EventEmitter(), bike: 'bot', antEnabled: false, heartRateEnabled: false,
    multiRoleInfo: TEST_MULTI_ROLE_INFO,
    healthMonitor: {on() {}, stop() {}},
    detectAdapters: () => ({adapters: []}),
  });
  const originalWarn = console.warn;
  const warnings = [];
  console.warn = (...args) => warnings.push(args.join(' '));
  try {
    app.ensureServerStarted = async () => { throw new Error('adapter busy'); };
    const started = await app.startAdvertisingForRide('test');
    t.equal(started, false, 'advertising failure is reported instead of throwing');
    t.equal(app.serverStarted, false, 'advertising remains stopped');
    t.ok(warnings.some(line => /adapter busy/.test(line)), 'warning is logged with the failure reason');
  } finally {
    console.warn = originalWarn;
    await app.stop().catch(() => {});
  }
  t.end();
});

test('App.maintainConnections() restores advertising that failed to start during a ride', async t => {
  const app = new App({
    noble: new EventEmitter(), bike: 'bot', antEnabled: false, heartRateEnabled: false,
    multiRoleInfo: TEST_MULTI_ROLE_INFO,
    healthMonitor: {on() {}, stop() {}},
    detectAdapters: () => ({adapters: []}),
  });
  app.logger = {log() {}, warn() {}, error() {}};
  let started = 0;
  app.bikeConnected = true;
  app.serverStarted = false;
  app.ensureServerStarted = async () => { started += 1; app.serverStarted = true; };
  try {
    await app.maintainConnections();
    t.equal(started, 1, 'a missing output is restarted while the bike is connected');
    app.serverStarted = false;
    await app.maintainConnections();
    t.equal(started, 1, 'the retry floor prevents a hot loop');
    app.nextServerRetryAt = 0;
    await app.maintainConnections();
    t.equal(started, 2, 'the output is retried once the floor expires');
  } finally {
    app.serverStarted = false;
    await app.stop().catch(() => {});
  }
  t.end();
});

test('App.refreshRadioRoles() rebinds the bike radio when the configured adapter disappears', async t => {
  const app = new App({
    noble: new EventEmitter(), bike: 'bot', antEnabled: false, heartRateEnabled: false,
    bikeAdapter: 'hci0', serverAdapter: 'hci1', serverAdapters: ['hci1'],
    multiRoleInfo: TEST_MULTI_ROLE_INFO,
    healthMonitor: {on() {}, stop() {}},
    detectAdapters: () => ({adapters: ['hci1'], bikeAdapter: 'hci1', serverAdapter: 'hci1'}),
  });
  app.logger = {log() {}, warn() {}, error() {}};
  try {
    app.serverAdapters = ['hci1'];
    app.opts.serverAdapters = ['hci1'];
    const changed = await app.refreshRadioRoles({reason: 'test', force: true});
    t.ok(changed, 'a vanished bike adapter is a change');
    t.equal(app.opts.bikeAdapter, 'hci1', 'the surviving radio takes over bike scanning');
    t.equal(app.pendingNobleReinit, true, 'noble is rebound before the next discovery');
  } finally {
    await app.stop().catch(() => {});
  }
  t.end();
});

test('App.refreshRadioRoles() never switches the bike radio mid-ride', async t => {
  const app = new App({
    noble: new EventEmitter(), bike: 'bot', antEnabled: false, heartRateEnabled: false,
    bikeAdapter: 'hci0', serverAdapter: 'hci1', serverAdapters: ['hci1'],
    multiRoleInfo: TEST_MULTI_ROLE_INFO,
    healthMonitor: {on() {}, stop() {}},
    detectAdapters: () => ({adapters: ['hci1'], bikeAdapter: 'hci1', serverAdapter: 'hci1'}),
  });
  app.logger = {log() {}, warn() {}, error() {}};
  try {
    app.bikeConnected = true;
    app.bike = {address: 'aa:bb'};
    await app.refreshRadioRoles({reason: 'test', force: true});
    t.equal(app.opts.bikeAdapter, 'hci0', 'the radio in use is left alone');
    t.equal(app.pendingNobleReinit, false, 'no rebind is queued');
  } finally {
    app.bike = null;
    await app.stop().catch(() => {});
  }
  t.end();
});

test('App.ensureServerStarted() coalesces concurrent starts into one attempt', async t => {
  const app = new App({noble: new EventEmitter(), bike: 'bot', antEnabled: false, heartRateEnabled: false,
    healthMonitor: {on() {}, stop() {}}});
  app.logger = {log() {}, warn() {}, error() {}};
  let inits = 0;
  let starts = 0;
  app.initializeBleServers = async () => {
    inits += 1;
    app.server = {
      start: async () => { starts += 1; await new Promise(resolve => setTimeout(resolve, 5)); },
      stop: async () => {},
    };
  };
  try {
    await Promise.all([app.ensureServerStarted('first'), app.ensureServerStarted('second')]);
    t.equal(inits, 1, 'only one set of bindings is opened');
    t.equal(starts, 1, 'only one start attempt is made');
    t.equal(app.serverStarted, true, 'advertising is live afterwards');
  } finally {
    app.server = null;
    await app.stop().catch(() => {});
  }
  t.end();
});

test('App resolves BLE HR exposure and ANT+ HRM mode independently', (t) => {
  const singleAuto = createTestApp({heartRateEnabled: undefined, multiAdapter: false});
  const singleExplicit = createTestApp({heartRateEnabled: true, multiAdapter: false});
  const singleKeiser = createTestApp({bike: 'keiser', heartRateEnabled: undefined, multiAdapter: false});
  const singleFtms = createTestApp({bike: 'ftms', heartRateEnabled: undefined, multiAdapter: false});
  const disabled = createTestApp({heartRateEnabled: false, multiAdapter: false});
  const bikeSource = createTestApp({heartRateEnabled: true, multiAdapter: true, heartRateSource: 'bike'});
  const sensorSource = createTestApp({multiAdapter: false, heartRateSource: 'sensor'});
  const dualAuto = createTestApp({heartRateEnabled: undefined, multiAdapter: true});
  const antHrmDisabled = createTestApp({heartRateEnabled: true, multiAdapter: false, antHrmEnabled: false});
  try {
    t.equal(singleAuto.heartRateBleOutputEnabled, false, 'single-adapter auto hides BLE HR');
    t.equal(singleAuto.antHrmMode, 'lazy', 'single-adapter auto keeps ANT+ HRM lazy');
    t.equal(singleAuto.heartRateAutoPreference, false, 'single-adapter auto mode does not scan for BLE HR');
    t.equal(singleAuto.hrClient, null, 'no external HR client without a second adapter');
    t.equal(singleExplicit.heartRateBleOutputEnabled, true, 'explicit heartRateEnabled keeps BLE HR on one adapter');
    t.equal(singleExplicit.antHrmMode, 'eager', 'explicit heartRateEnabled makes ANT+ HRM eager');
    t.equal(singleKeiser.heartRateBleOutputEnabled, false, 'Keiser auto mode does not expose BLE HR service');
    t.equal(singleKeiser.antHrmMode, 'lazy', 'Keiser auto mode uses lazy ANT+ HRM');
    t.equal(singleFtms.heartRateBleOutputEnabled, false, 'FTMS auto mode does not expose BLE HR service');
    t.equal(singleFtms.antHrmMode, 'lazy', 'FTMS auto mode uses lazy ANT+ HRM');
    t.equal(disabled.heartRateBleOutputEnabled, false, 'heartRateEnabled false disables BLE output');
    t.equal(disabled.antHrmMode, 'off', 'heartRateEnabled false disables ANT+ HRM');
    t.equal(disabled.hrClient, null, 'disabled HR has no client');
    t.equal(bikeSource.heartRateBleOutputEnabled, true, 'bike source with explicit enable keeps BLE HR enabled');
    t.equal(bikeSource.antHrmMode, 'eager', 'bike source with explicit enable keeps HRM eager');
    t.equal(bikeSource.hrClient, null, 'bike source does not scan for BLE HR');
    t.equal(sensorSource.heartRateBleOutputEnabled, true, 'sensor source exposes BLE HR on one adapter');
    t.equal(sensorSource.antHrmMode, 'eager', 'sensor source makes HRM eager');
    t.ok(sensorSource.hrClient, 'sensor source opts into BLE HR scanning on one adapter');
    t.equal(dualAuto.heartRateBleOutputEnabled, true, 'dual-adapter auto keeps BLE HR exposed');
    t.equal(dualAuto.antHrmMode, 'lazy', 'dual-adapter auto keeps ANT+ HRM lazy');
    t.ok(dualAuto.hrClient, 'dual-adapter auto creates the external HR client');
    t.equal(antHrmDisabled.heartRateBleOutputEnabled, true, 'antHrmEnabled false leaves BLE HR enabled');
    t.equal(antHrmDisabled.antHrmMode, 'off', 'antHrmEnabled false disables ANT+ HRM');
  } finally {
    destroyTestApp(singleAuto);
    destroyTestApp(singleExplicit);
    destroyTestApp(singleKeiser);
    destroyTestApp(singleFtms);
    destroyTestApp(disabled);
    destroyTestApp(bikeSource);
    destroyTestApp(sensorSource);
    destroyTestApp(dualAuto);
    destroyTestApp(antHrmDisabled);
  }
  t.end();
});

test('App constructor resolves antEnabled from antAuto and syncs HRM with HR output', async (t) => {
  const create = (overrides) => new App({
    noble: Object.assign(new EventEmitter(), {state: 'poweredOn'}),
    bike: 'bot',
    antAuto: true,
    heartRateEnabled: false,
    multiAdapter: false,
    healthMonitor: {on() {}, stop() {}},
    bleMultiOutput: false,
    serverAdapters: ['hci0'],
    multiRoleInfo: TEST_MULTI_ROLE_INFO,
    ...overrides,
  });
  const auto = create({antEnabled: undefined});
  const explicitOff = create({antEnabled: false});
  try {
    t.equal(auto.antEnabled, true, 'unset antEnabled falls back to antAuto');
    t.ok(auto.antServer, 'ANT server created in auto mode');
    t.equal(auto.antServer.hrmEnabled, false, 'HRM starts disabled when HR output is disabled');
    t.equal(auto.antServer.hrmInterval, null, 'no HRM broadcast timer');
    t.equal(explicitOff.antEnabled, false, 'explicit antEnabled false wins over antAuto');
    t.equal(explicitOff.antServer, null, 'no ANT server when explicitly disabled');
  } finally {
    await auto.stop().catch(() => {});
    await explicitOff.stop().catch(() => {});
    destroyTestApp(auto);
    destroyTestApp(explicitOff);
  }
  t.end();
});

test('App keeps auto-mode HR output config-driven when the connected bike changes', (t) => {
  const app = createTestApp({bike: 'autodetect', heartRateEnabled: undefined, multiAdapter: false});
  const ant = createFakeAntServer();
  app.antServer = ant;
  app.server = {entries: [{server: {}}]};
  app.logger = {log() {}, warn() {}, error() {}};
  try {
    t.equal(app.heartRateBleOutputEnabled, false, 'single-adapter autodetect starts without BLE HR');
    app.bike = {label: 'keiser', supportsHeartRate: true};
    app.updateHeartRateOutputForBike();
    t.equal(app.heartRateBleOutputEnabled, false, 'Keiser does not expose BLE HR in auto mode');
    t.equal(app.antHrmMode, 'lazy', 'Keiser keeps ANT+ HRM lazy in auto mode');
    t.deepEqual(ant.setHrmEnabledCalls, [], 'auto mode does not eagerly enable ANT+ HRM');
    t.equal(app.pendingServerRebuild, false, 'auto mode queues no BLE rebuild for Keiser');
  } finally {
    destroyTestApp(app);
  }
  t.end();
});

test('App rebuilds BLE and syncs eager ANT+ HRM for bike source when the bike changes', (t) => {
  const app = createTestApp({bike: 'autodetect', heartRateSource: 'bike', multiAdapter: false});
  const ant = createFakeAntServer();
  app.antServer = ant;
  app.server = {entries: [{server: {}}]};
  app.logger = {log() {}, warn() {}, error() {}};
  try {
    t.equal(app.heartRateBleOutputEnabled, false, 'bike source starts without BLE HR for autodetect');
    t.equal(app.antHrmMode, 'off', 'ANT+ HRM starts off for autodetect bike source');
    app.bike = {label: 'keiser', supportsHeartRate: true};
    app.updateHeartRateOutputForBike();
    t.equal(app.heartRateBleOutputEnabled, true, 'Keiser enables BLE HR for bike source');
    t.equal(app.antHrmMode, 'eager', 'Keiser makes ANT+ HRM eager for bike source');
    t.deepEqual(ant.setHrmEnabledCalls, [true], 'ANT HRM channel enabled');
    t.equal(app.pendingServerRebuild, true, 'BLE output rebuild queued to expose 0x180D');

    app.pendingServerRebuild = false;
    app.server.entries[0].server.hrService = {};
    app.bike = {label: 'ic4', supportsHeartRate: false};
    app.updateHeartRateOutputForBike();
    t.equal(app.heartRateBleOutputEnabled, false, 'non-HR bike disables BLE HR');
    t.equal(app.antHrmMode, 'off', 'non-HR bike disables ANT+ HRM');
    t.deepEqual(ant.setHrmEnabledCalls, [true, false], 'ANT HRM channel disabled');
    t.equal(app.pendingServerRebuild, true, 'BLE output rebuild queued to remove 0x180D');
  } finally {
    destroyTestApp(app);
  }
  t.end();
});

test('App opens the lazy ANT+ HRM once on the first positive console heart rate', (t) => {
  const app = createTestApp({bike: 'keiser', heartRateEnabled: undefined, multiAdapter: false});
  const ant = createFakeAntServer();
  const ble = createFakeBleServer();
  app.antServer = ant;
  app.server = ble;
  try {
    app.onBikeStats({power: 150, cadence: 80, speed: 5, heartRate: 0});
    t.equal(ant.hrmEnabled, false, '0 bpm does not open the HRM');
    t.deepEqual(ant.setHrmEnabledCalls, [], 'no HRM enable call for 0 bpm');

    app.onBikeStats({power: 150, cadence: 80, speed: 5, heartRate: 72});
    t.equal(ant.hrmEnabled, true, 'positive console HR opens the HRM');
    t.deepEqual(ant.setHrmEnabledCalls, [true], 'HRM enabled exactly once');
    t.equal(ant.hrUpdates[ant.hrUpdates.length - 1], 72, 'ANT+ receives the console HR');

    app.onBikeStats({power: 160, cadence: 85, speed: 5, heartRate: 80});
    t.deepEqual(ant.setHrmEnabledCalls, [true], 'later samples do not re-enable the HRM');
    t.equal(ant.hrUpdates[ant.hrUpdates.length - 1], 80, 'ANT+ continues receiving HR');
    t.ok(ble.heartRates.every(value => value === 0), 'single-adapter auto sends no HR over BLE');
  } finally {
    destroyTestApp(app);
  }
  t.end();
});

test('App opens the lazy ANT+ HRM from an external BLE heart-rate reading', (t) => {
  const app = createTestApp({multiAdapter: true, heartRateEnabled: undefined, heartRateSource: 'auto'});
  const ant = createFakeAntServer();
  const ble = createFakeBleServer();
  app.antServer = ant;
  app.server = ble;
  try {
    t.equal(app.antHrmMode, 'lazy', 'dual-adapter auto keeps ANT+ HRM lazy');
    app.onHeartRate(88);
    t.equal(ant.hrmEnabled, true, 'external HR opens the HRM');
    t.deepEqual(ant.setHrmEnabledCalls, [true], 'HRM enabled once');
    t.equal(ant.hrUpdates[ant.hrUpdates.length - 1], 88, 'ANT+ receives the external HR');
    t.equal(ble.heartRates[ble.heartRates.length - 1], 88, 'BLE receives the external HR');

    app.onHeartRate(0);
    t.equal(ant.hrmEnabled, true, 'latch stays open through gaps');
    t.equal(ant.hrUpdates[ant.hrUpdates.length - 1], 0, 'ANT+ sends 0 through the gap');
    app.onHeartRate(92);
    t.deepEqual(ant.setHrmEnabledCalls, [true], 'no further enable calls');
    t.equal(ant.hrUpdates[ant.hrUpdates.length - 1], 92, 'ANT+ resumes HR');
  } finally {
    destroyTestApp(app);
  }
  t.end();
});

test('App resets the lazy ANT+ HRM latch when ANT+ stops', (t) => {
  const app = createTestApp({multiAdapter: true, heartRateEnabled: undefined, heartRateSource: 'auto'});
  const ant = createFakeAntServer();
  app.antServer = ant;
  try {
    app.onHeartRate(95);
    t.equal(app.antHrmLatchOpen, true, 'latch opened');
    app.stopAnt();
    t.equal(app.antHrmLatchOpen, false, 'stop resets the latch');
    t.equal(ant.hrmEnabled, false, 'stop disables the HRM');
    t.deepEqual(ant.setHrmEnabledCalls, [true, false], 'stop calls setHrmEnabled(false)');

    app.onHeartRate(0);
    t.equal(ant.hrmEnabled, false, 'next session starts closed');
    app.onHeartRate(80);
    t.equal(ant.hrmEnabled, true, 'positive HR in the next session opens it again');
    t.deepEqual(ant.setHrmEnabledCalls, [true, false, true], 'latch can open once per session');
  } finally {
    destroyTestApp(app);
  }
  t.end();
});

test('App keeps an explicitly enabled ANT+ HRM eager across stop and start', async (t) => {
  const app = new App({
    noble: Object.assign(new EventEmitter(), {state: 'poweredOn'}),
    bike: 'bot',
    antEnabled: true,
    heartRateEnabled: true,
    multiAdapter: false,
    healthMonitor: {on() {}, stop() {}},
    bleMultiOutput: false,
    serverAdapters: ['hci0'],
    multiRoleInfo: TEST_MULTI_ROLE_INFO,
  });
  app.logger = {log() {}, warn() {}, error() {}};
  try {
    t.equal(app.antHrmMode, 'eager', 'explicit heartRateEnabled selects eager HRM');
    t.ok(app.antServer, 'ANT server created');
    t.equal(app.antServer.hrmEnabled, true, 'HRM is enabled from construction');
    app.stopAnt();
    t.equal(app.antServer.hrmEnabled, true, 'eager HRM setup survives stopAnt');
    app.antHrmMode = 'eager';
    app.heartRateBleOutputEnabled = true;
    app.antServer = createFakeAntServer({hrmEnabled: true});
    app.onHeartRate(75);
    t.equal(app.antServer.hrUpdates[app.antServer.hrUpdates.length - 1], 75, 'HR is forwarded');
    app.stopAnt();
    t.deepEqual(app.antServer.setHrmEnabledCalls, [], 'eager mode is never disabled on stop');
    t.equal(app.antServer.hrmEnabled, true, 'HRM remains configured for the next start');
  } finally {
    await app.stop().catch(() => {});
    destroyTestApp(app);
  }
  t.end();
});

test('App never enables ANT+ HRM when antHrmEnabled is false', (t) => {
  const cases = [
    createTestApp({heartRateEnabled: undefined, multiAdapter: false, antHrmEnabled: false}),
    createTestApp({heartRateEnabled: true, multiAdapter: false, antHrmEnabled: false}),
    createTestApp({heartRateEnabled: undefined, multiAdapter: true, antHrmEnabled: false}),
  ];
  try {
    for (const app of cases) {
      const ant = createFakeAntServer();
      app.antServer = ant;
      t.equal(app.antHrmMode, 'off', 'HRM mode is off');
      app.onHeartRate(90);
      app.onBikeStats({power: 120, cadence: 80, speed: 5, heartRate: 90});
      t.equal(ant.hrmEnabled, false, 'HRM remains disabled');
      t.deepEqual(ant.setHrmEnabledCalls, [], 'no lazy or eager enable calls');
      t.ok(ant.hrUpdates.every(value => value === 0), 'ANT+ HRM receives no heart rate');
    }
  } finally {
    for (const app of cases) {
      destroyTestApp(app);
    }
  }
  t.end();
});

test('App.resolveHeartRate prioritizes fresh sensor HR over console HR and falls back', (t) => {
  let clock = 100;
  const app = createTestApp({monotonicNow: () => clock, heartRateSource: 'auto', multiAdapter: true});
  try {
    t.equal(app.resolveHeartRate(), 0, 'both sources absent returns 0');
    app.onHeartRate(155);
    app.bikeHeartRate = {value: 140, at: app.monotonicNow()};
    t.equal(app.resolveHeartRate(), 155, 'fresh sensor reading wins in auto mode');
    clock = 111;
    app.bikeHeartRate = {value: 140, at: app.monotonicNow()};
    t.equal(app.resolveHeartRate(), 140, 'stale sensor reading falls back to console HR');
    app.bikeHeartRate = null;
    t.equal(app.resolveHeartRate(), 0, 'both sources stale/absent returns 0');
  } finally {
    destroyTestApp(app);
  }
  t.end();
});

test('App defers HR discovery retries after HeartRateClient discovery-timeout', async t => {
  class FakeHeartRateClient extends EventEmitter {
    constructor() {
      super();
      this.connected = false;
      this.connecting = false;
      this.isScanning = false;
    }
    async connect() {}
    async disconnect() {}
  }
  const app = createTestApp({
    heartRateSource: 'sensor',
    multiAdapter: false,
    HeartRateClient: FakeHeartRateClient,
    detectAdapters: () => ({adapters: []}),
  });
  app.logger = {log() {}, warn() {}, error() {}};
  let attempts = 0;
  app.connectHeartRateSensor = async () => { attempts += 1; };
  try {
    const client = app.hrClient;
    t.ok(client, 'explicit sensor source creates a client on one adapter');
    app.bikeConnected = true;
    app.serverStarted = true;
    app.server = {entries: []};
    client.emit('discovery-timeout');
    t.ok(app.hrRetryAt > Date.now(), 'retry is scheduled in the future');
    t.equal(app.hrRetryDelayMs, 10000, 'retry delay backs off exponentially');

    await app.maintainConnections();
    t.equal(attempts, 0, 'maintenance does not retry before the backoff expires');
    app.hrRetryAt = 0;
    await app.maintainConnections();
    t.equal(attempts, 1, 'maintenance retries once the backoff expires');
  } finally {
    app.bikeConnected = false;
    app.maintenanceInterval.cancel();
    await app.stop().catch(() => {});
    destroyTestApp(app);
  }
  t.end();
});

test('App merges console and BLE heart rate according to heartRateSource', (t) => {
  let clock = 100;
  const updates = [];
  const latest = () => updates[updates.length - 1];
  const app = createTestApp({monotonicNow: () => clock, heartRateSource: 'auto', multiAdapter: true});
  app.server = {
    ensureCscCapabilities() {},
    updatePower() {},
    updateCsc() {},
    updateHeartRate(hr) { updates.push(hr); },
  };
  app.antServer = {
    isRunning: false,
    updateMeasurement() {},
    updateHeartRate(hr) { updates.push(hr); },
  };
  try {
    app.onBikeStats({power: 150, cadence: 80, speed: 5, heartRate: 140});
    t.equal(latest(), 140, 'console heart rate is forwarded when no BLE sensor is present');

    clock += 1;
    app.onHeartRate(155);
    t.equal(latest(), 155, 'BLE sensor heart rate is forwarded');

    app.onBikeStats({power: 150, cadence: 80, speed: 5, heartRate: 141});
    t.equal(latest(), 155, 'fresh BLE sensor reading wins in auto mode');

    clock = 112; // 11 seconds after the BLE reading at t=101.
    app.onBikeStats({power: 150, cadence: 80, speed: 5, heartRate: 142});
    t.equal(latest(), 142, 'stale BLE reading falls back to console heart rate');

    app.heartRateSource = 'bike';
    app.onHeartRate(160);
    app.onBikeStats({power: 150, cadence: 80, speed: 5, heartRate: 143});
    t.equal(latest(), 143, 'bike source ignores BLE sensor heart rate');

    app.heartRateSource = 'sensor';
    t.equal(app.resolveHeartRate(), 160, 'sensor source uses a fresh BLE reading');
    app.onHeartRate(0);
    t.equal(app.resolveHeartRate(), 0, 'zero BLE reading clears the sensor reading');
    app.onHeartRate(160);
    clock = 200;
    t.equal(app.resolveHeartRate(), 0, 'sensor source reports none when the BLE reading is stale');

    app.heartRateSource = 'bike';
    app.onBikeStats({power: 150, cadence: 80, speed: 5, heartRate: 0});
    t.equal(latest(), 0, 'zero console heart rate clears the bike reading');
  } finally {
    destroyTestApp(app);
  }
  t.end();
});

test('App.onBikeStats() uses optional BLE CSC speed and cadence as fallbacks', (t) => {
  let clock = 10;
  const app = createTestApp({monotonicNow: () => clock});
  app.antServer = {
    isRunning: true,
    updateMeasurement() {},
    updateHeartRate() {},
  };
  try {
    app.onSpeedSensorStats({wheelRevolutions: 10, revolutionsSinceLastEvent: 1, timeSinceLastEvent: 0.5, speedMps: 7});
    app.onCadenceSensorStats({crankRevolutions: 5, revolutionsSinceLastEvent: 1, timeSinceLastEvent: 0.8, cadenceRpm: 75});

    app.onBikeStats({power: 150, cadence: 0});
    t.equal(app.currentCadence, 75, 'external cadence is used when the bike reports none');
    t.ok(Math.abs(app.currentSpeed - 7) < 1e-9, 'external wheel speed is used when the bike reports none');

    app.onBikeStats({power: 150, cadence: 80, speed: 5});
    t.equal(app.currentCadence, 80, 'bike cadence wins when it is present');
    t.ok(Math.abs(app.currentSpeed - 5) < 1e-9, 'native bike speed wins over the CSC sensor');

    clock += 6; // external readings are now older than the 5 s fallback window
    app.onBikeStats({power: 150, cadence: 0});
    t.equal(app.currentCadence, 0, 'stale external cadence is ignored');
    t.equal(app.currentSpeed, 0, 'stale external speed is ignored');
  } finally {
    destroyTestApp(app);
  }
  t.end();
});

test('App.raceConnectWatchdog() accepts an extended connect budget', async (t) => {
  const app = createTestApp();
  try {
    const error = await app.raceConnectWatchdog(new Promise(() => {}), {timeoutMs: 15})
      .then(() => null, err => err);
    t.match(error?.message, /watchdog expired/, 'custom timeout expires the wait');
  } finally {
    destroyTestApp(app);
  }
  t.end();
});

test('App.raceConnectWatchdog() leaves a 5s margin over the autodetect scan window', async (t) => {
  const clock = sinon.useFakeTimers();
  const app = createTestApp({bikeConnectTimeout: 1});
  try {
    let settled = null;
    const pending = app.raceConnectWatchdog(new Promise(() => {}), {discovery: true}).then(
      () => null,
      error => {
        settled = error;
        return error;
      }
    );
    clock.tick(1000 + 4999);
    await Promise.resolve();
    t.equal(settled, null, 'watchdog waits beyond the old 1s margin');
    clock.tick(2);
    await Promise.resolve();
    await Promise.resolve();
    const error = await pending;
    t.match(error?.message, /bike discovery watchdog expired/, 'watchdog still fires after the 5s margin');
  } finally {
    clock.restore();
    await app.stop().catch(() => {});
    destroyTestApp(app);
  }
  t.end();
});

test('App.publishTelemetry includes speed, distance and elapsed time for FE-C', (t) => {
  let clock = 50;
  let captured = null;
  const app = createTestApp({monotonicNow: () => clock});
  app.antServer = {
    isRunning: true,
    updateMeasurement(measurement) { captured = measurement; },
    updateHeartRate() {},
  };
  try {
    app.onBikeStats({power: 200, cadence: 90, speed: 6});
    clock += 1;
    app.onBikeStats({power: 200, cadence: 90, speed: 6});
    t.ok(captured, 'measurement delivered to ANT+');
    t.equal(captured.speed, 6, 'speed forwarded');
    t.ok(captured.distanceMeters > 0, 'distance derived from wheel kinematics');
    t.ok(captured.elapsedSeconds > 0, 'elapsed time forwarded');
  } finally {
    destroyTestApp(app);
  }
  t.end();
});

test('estimateSpeedMps() never invents speed at zero cadence and validates its bounds', (t) => {
  t.equal(estimateSpeedMps(0), 0, 'zero cadence is zero speed');
  t.equal(estimateSpeedMps(0, {min: 5}), 0, 'a minimum clamp cannot create phantom speed while stopped');
  t.equal(estimateSpeedMps(-20), 0, 'negative cadence is zero speed');
  t.equal(estimateSpeedMps(Number.NaN), 0, 'NaN cadence is zero speed');
  t.equal(estimateSpeedMps(undefined), 0, 'missing cadence is zero speed');
  t.ok(Math.abs(estimateSpeedMps(90) - 9.45) < 1e-9, '90 rpm uses the default circumference and gear ratio');
  t.equal(estimateSpeedMps(1000), 25, 'fast cadence clamps to the default maximum');
  t.equal(estimateSpeedMps(10, {min: 6}), 6, 'the minimum clamp applies to moving readings');
  t.ok(Math.abs(estimateSpeedMps(90, {min: 50, max: 10}) - 9.45) < 1e-9, 'an inverted clamp falls back to defaults');
  t.ok(Math.abs(estimateSpeedMps(90, {min: Number.NaN, max: Number.NaN}) - 9.45) < 1e-9, 'NaN bounds fall back to defaults');
  t.ok(Math.abs(estimateSpeedMps(90, {circumferenceM: 0, gearFactor: -1}) - 9.45) < 1e-9, 'invalid ratio/circumference fall back to defaults');
  t.equal(estimateSpeedMps(90, {max: 5}), 5, 'an explicit finite maximum still applies');
  t.end();
});

test('resolveBikeConnectTimeoutSeconds() turns unsafe values into a finite default', (t) => {
  t.equal(resolveBikeConnectTimeoutSeconds(0), 30, '0 no longer disables the watchdog');
  t.equal(resolveBikeConnectTimeoutSeconds(-5), 30, 'negative falls back to default');
  t.equal(resolveBikeConnectTimeoutSeconds(Number.NaN), 30, 'NaN falls back to default');
  t.equal(resolveBikeConnectTimeoutSeconds(Number.POSITIVE_INFINITY), 30, 'Infinity falls back to default');
  t.equal(resolveBikeConnectTimeoutSeconds('nonsense'), 30, 'non-numeric text falls back to default');
  t.equal(resolveBikeConnectTimeoutSeconds(null), 30, 'null falls back to default');
  t.equal(resolveBikeConnectTimeoutSeconds(undefined), 30, 'undefined falls back to default');
  t.equal(resolveBikeConnectTimeoutSeconds(0.03), 0.03, 'a small positive test budget is preserved');
  t.equal(resolveBikeConnectTimeoutSeconds('12'), 12, 'a numeric string is accepted');
  t.end();
});

test('App.raceConnectWatchdog() uses the safe default when bikeConnectTimeout is 0', async (t) => {
  const clock = sinon.useFakeTimers();
  const app = createTestApp({bikeConnectTimeout: 0});
  try {
    t.equal(app.bikeConnectTimeoutSeconds, 30, 'the app keeps the safe default connect budget');
    t.equal(app.connectTimeout, undefined, 'the obsolete dead timer is not created');
    let settled = null;
    const pending = app.raceConnectWatchdog(new Promise(() => {})).then(
      () => null,
      error => {
        settled = error;
        return error;
      }
    );
    clock.tick(29999);
    await Promise.resolve();
    t.equal(settled, null, 'still waiting just before the default bound');
    clock.tick(2);
    await Promise.resolve();
    await Promise.resolve();
    const error = await pending;
    t.match(error?.message, /watchdog expired/, 'a hung connect fails at the default bound');
  } finally {
    clock.restore();
    await app.stop().catch(() => {});
    destroyTestApp(app);
  }
  t.end();
});

test('App.run() arms a finite connect watchdog when bikeConnectTimeout is 0', async (t) => {
  const app = createTestApp({
    bikeConnectTimeout: 0,
    minimumRetryDelayMs: 0,
    connectionRetryDelay: 0,
    detectAdapters: () => ({adapters: []}),
  });
  const captured = [];
  const originalRace = app.raceConnectWatchdog.bind(app);
  app.raceConnectWatchdog = async (promise, options = {}) => {
    if (options.discovery) return originalRace(promise, options);
    captured.push(options);
    throw new Error('bike connect watchdog expired');
  };
  let bikeDisconnects = 0;
  const bike = Object.assign(new EventEmitter(), {
    address: 'AA:BB:CC:DD:EE:FF',
    connect: () => new Promise(() => {}),
    disconnect: async () => { bikeDisconnects += 1; },
  });
  app.createBikeClient = async () => bike;
  app.ensureBluetoothPoweredOn = async () => {};
  app.attachNobleDiagnostics = () => {};
  app.startAdvertisingForRide = async () => true;
  app.startOptionalSensors = async () => {};
  app.logger = {log() {}, warn() {}, error() {}};
  app.sleep = async () => { app.keepRunning = false; };
  try {
    await app.run();
    t.equal(captured.length, 1, 'bike.connect is raced with a watchdog');
    t.equal(captured[0].timeoutMs, 30000, '0 seconds resolves to the 30 s default');
    t.equal(bikeDisconnects, 1, 'the hung connect is cleaned up');
  } finally {
    app.keepRunning = false;
    await app.stop().catch(() => {});
    destroyTestApp(app);
  }
  t.end();
});

test('App pauses report zero then hold receivers for the reconnect grace', async (t) => {
  const clock = sinon.useFakeTimers();
  const app = createTestApp({serverReconnectGrace: 60, detectAdapters: () => ({adapters: []})});
  let serverStops = 0;
  app.logger = {log() {}, warn() {}, error() {}};
  app.server = {
    async stop() { serverStops += 1; },
    ensureCscCapabilities() {},
    updatePower() {},
    updateCsc() {},
    updateHeartRate() {},
  };
  app.serverStarted = true;
  app.bikeConnected = true;
  app.pingInterval.reset();
  app.statsTimeout.reset();
  app.bikeDisconnectTimeout.reset();
  app.maintenanceInterval.reset();
  try {
    app.onBikeStats({power: 200, cadence: 80, speed: 5});
    t.ok(app.power > 0, 'ride starts with real power');

    clock.tick(10000);
    t.equal(app.power, 0, 'outputs report zero after bikeReceiveTimeout');
    t.equal(app.bikeConnected, true, 'bike is not yet treated as lost');
    t.equal(serverStops, 0, 'receivers stay connected while the bike is only paused');

    clock.tick(50000);
    t.equal(app.bikeConnected, false, 'bike is treated lost at bikeDisconnectTimeout');
    t.equal(app.receiverGraceActive, true, 'grace starts when the bike is released');
    t.equal(serverStops, 0, 'advertising remains live during the grace period');

    clock.tick(60000);
    await Promise.resolve();
    await Promise.resolve();
    t.equal(serverStops, 1, 'advertising stops once the grace period expires');
    t.equal(app.receiverGraceActive, false, 'grace is no longer active');
    t.ok(app.maintenanceInterval._timeout, 'maintenance stays armed between rides');
  } finally {
    app.pingInterval.cancel();
    app.statsTimeout.cancel();
    app.bikeDisconnectTimeout.cancel();
    app.receiverGrace.cancel();
    app.maintenanceInterval.cancel();
    clock.restore();
    await app.stop().catch(() => {});
    destroyTestApp(app);
  }
  t.end();
});

test('App.maintainConnections() defers a queued rebuild for a connected central, then applies it after disconnect', async (t) => {
  const app = createTestApp({
    heartRateEnabled: false,
    detectAdapters: () => ({adapters: ['hci0']}),
  });
  app.logger = {log() {}, warn() {}, error() {}};
  let resets = 0;
  let starts = 0;
  let recoverCalls = 0;
  app.bikeConnected = true;
  app.serverStarted = true;
  app.pendingServerRebuild = true;
  app.server = {
    entries: [{adapter: 'hci0', server: {state: 'started', connectionCount: 1}}],
    degraded: false,
    recover: async () => {
      recoverCalls += 1;
      return true;
    },
  };
  app.resetBleServers = async () => {
    resets += 1;
    app.serverStarted = false;
  };
  app.ensureServerStarted = async () => {
    starts += 1;
    app.serverStarted = true;
  };
  try {
    await app.maintainConnections();
    t.equal(resets, 0, 'connected central keeps the live output during a queued rebuild');
    t.equal(recoverCalls, 0, 'healthy server does not need recovery');
    t.equal(starts, 0, 'output is not restarted while the central is connected');
    t.equal(app.pendingServerRebuild, true, 'queued rebuild remains pending while the central is connected');

    app.server.entries[0].server.connectionCount = 0;
    await app.maintainConnections();
    t.equal(resets, 1, 'queued rebuild applies once the central disconnects');
    t.equal(starts, 1, 'new roles advertise after the queued rebuild');
    t.equal(app.pendingServerRebuild, false, 'queued rebuild is consumed');

    let initialized = 0;
    let started = 0;
    app.ensureServerStarted = App.prototype.ensureServerStarted.bind(app);
    app.server = {entries: [], stop: async () => {}};
    app.resetBleServers = async () => {
      resets += 1;
      app.server = null;
      app.serverStarted = false;
    };
    app.initializeBleServers = async () => {
      initialized += 1;
      app.server = {
        entries: [],
        start: async () => { started += 1; },
        stop: async () => {},
      };
    };
    app.pendingServerRebuild = true;
    await app.ensureServerStarted('next-ride');
    t.equal(resets, 2, 'next advertising start resets the stale bindings');
    t.equal(initialized, 1, 'next advertising start opens the new roles');
    t.equal(started, 1, 'next advertising start broadcasts on the new roles');
    t.equal(app.pendingServerRebuild, false, 'queued rebuild consumed at next start');
  } finally {
    app.bikeConnected = false;
    app.maintenanceInterval.cancel();
    await app.stop().catch(() => {});
    destroyTestApp(app);
  }
  t.end();
});

test('App.maintainConnections() checks deferred rebuild adapters without per-tick detectAdapters probes', async (t) => {
  const clock = sinon.useFakeTimers({now: 1700000000000});
  let detectCalls = 0;
  let adapterPresent = true;
  let adapterChecks = 0;
  const app = createTestApp({
    heartRateEnabled: false,
    detectAdapters: () => {
      detectCalls += 1;
      return {adapters: adapterPresent ? ['hci0'] : []};
    },
    adapterExists: (adapter) => {
      adapterChecks += 1;
      return adapter === 'hci0' && adapterPresent;
    },
  });
  app.logger = {log() {}, warn() {}, error() {}};
  let resets = 0;
  let starts = 0;
  app.bikeConnected = true;
  app.serverStarted = true;
  app.pendingServerRebuild = true;
  app.server = {
    entries: [{adapter: 'hci0', server: {state: 'started', connectionCount: 1}}],
    degraded: false,
    stop: async () => {},
  };
  app.resetBleServers = async () => {
    resets += 1;
    app.serverStarted = false;
  };
  app.ensureServerStarted = async () => {
    starts += 1;
    app.serverStarted = true;
  };
  try {
    app.lastAdapterProbeAt = 0;
    for (let i = 0; i < 12; i++) {
      await app.maintainConnections();
      clock.tick(5000);
    }
    t.equal(detectCalls, 1, 'detectAdapters runs once for the normal 60s probe, not every maintenance tick');
    t.equal(resets, 0, 'deferred rebuild remains blocked while the adapter exists and a central is connected');
    t.equal(app.pendingServerRebuild, true, 'queued rebuild remains pending');
    t.ok(adapterChecks >= 12, 'sysfs adapter existence check runs cheaply on each tick');

    adapterPresent = false;
    await app.maintainConnections();
    t.equal(resets, 1, 'removing the live adapter triggers the rebuild on the next tick');
    t.equal(starts, 1, 'advertising starts on the replacement output');
    t.equal(app.pendingServerRebuild, false, 'queued rebuild is consumed');
  } finally {
    app.bikeConnected = false;
    clock.restore();
    app.maintenanceInterval.cancel();
    await app.stop().catch(() => {});
    destroyTestApp(app);
  }
  t.end();
});

test('App.startServerOnce() defers a queued rebuild for a connected central', async (t) => {
  const app = createTestApp({
    heartRateEnabled: false,
    detectAdapters: () => ({adapters: ['hci0']}),
  });
  app.logger = {log() {}, warn() {}, error() {}};
  let resets = 0;
  app.bikeConnected = true;
  app.serverStarted = true;
  app.pendingServerRebuild = true;
  app.server = {
    entries: [{adapter: 'hci0', server: {state: 'started', connectionCount: 1}}],
    degraded: false,
    stop: async () => {},
  };
  app.resetBleServers = async () => {
    resets += 1;
    app.serverStarted = false;
  };
  app.initializeBleServers = async () => {};
  try {
    await app.ensureServerStarted('ride-reconnect');
    t.equal(resets, 0, 'rebuild is deferred while the central stays connected');
    t.equal(app.pendingServerRebuild, true, 'rebuild stays queued for later');
  } finally {
    app.bikeConnected = false;
    app.serverStartOperation = null;
    app.serverStarted = false;
    app.pendingServerRebuild = false;
    app.maintenanceInterval.cancel();
    await app.stop().catch(() => {});
    destroyTestApp(app);
  }
  t.end();
});

test('App.maintainConnections() rebuilds immediately when the live BLE adapter disappears', async (t) => {
  const app = createTestApp({
    heartRateEnabled: false,
    detectAdapters: () => ({adapters: ['hci1']}),
    adapterExists: adapter => adapter !== 'hci0',
  });
  const logs = [];
  app.logger = {log: (...args) => logs.push(args.join(' ')), warn() {}, error() {}};
  let resets = 0;
  let starts = 0;
  app.bikeConnected = true;
  app.serverStarted = true;
  app.pendingServerRebuild = true;
  app.server = {
    entries: [{adapter: 'hci0', server: {state: 'started', connectionCount: 1}}],
    degraded: false,
    stop: async () => {},
  };
  app.resetBleServers = async () => {
    resets += 1;
    app.serverStarted = false;
  };
  app.ensureServerStarted = async () => {
    starts += 1;
    app.serverStarted = true;
  };
  try {
    await app.maintainConnections();
    t.equal(resets, 1, 'rebuild runs immediately when the server adapter vanished');
    t.equal(starts, 1, 'advertising starts on the replacement adapter set');
    t.equal(app.pendingServerRebuild, false, 'queued rebuild is consumed');
    t.ok(logs.some(line => line.includes('applying queued BLE output rebuild (adapter-missing)')), 'rebuild reason logged');
  } finally {
    app.bikeConnected = false;
    app.maintenanceInterval.cancel();
    await app.stop().catch(() => {});
    destroyTestApp(app);
  }
  t.end();
});

test('App.maintainConnections() skips BLE work while advertising start is in flight', async (t) => {
  let probes = 0;
  const app = createTestApp({
    heartRateEnabled: false,
    detectAdapters: () => {
      probes += 1;
      return {adapters: ['hci0']};
    },
  });
  app.logger = {log() {}, warn() {}, error() {}};
  let resolves = 0;
  let starts = 0;
  let resolveStart;
  app.bikeConnected = true;
  app.serverStarted = false;
  app.pendingServerRebuild = true;
  app.serverStartOperation = new Promise(resolve => { resolveStart = resolve; });
  app.resetBleServers = async () => { resolves += 1; };
  app.ensureServerStarted = async () => { starts += 1; };
  try {
    await app.maintainConnections();
    t.equal(probes, 0, 'adapter role refresh skipped while start is in flight');
    t.equal(resolves, 0, 'bindings are not reset concurrently with startup');
    t.equal(starts, 0, 'no second start attempt is made');
  } finally {
    resolveStart();
    app.serverStartOperation = null;
    app.bikeConnected = false;
    app.maintenanceInterval.cancel();
    await app.stop().catch(() => {});
    destroyTestApp(app);
  }
  t.end();
});

test('App.maintainConnections() resets output and schedules retry when recover fails', async (t) => {
  const app = createTestApp({
    heartRateEnabled: false,
    detectAdapters: () => ({adapters: ['hci0']}),
  });
  app.logger = {log() {}, warn() {}, error() {}};
  let recoverCalls = 0;
  let resets = 0;
  let starts = 0;
  app.bikeConnected = true;
  app.serverStarted = true;
  app.pendingServerRebuild = true;
  app.server = {
    degraded: true,
    entries: [{server: {state: 'started', retired: true}}],
    recover: async () => {
      recoverCalls += 1;
      return false;
    },
  };
  app.resetBleServers = async () => {
    resets += 1;
    app.server = null;
    app.serverStarted = false;
  };
  app.ensureServerStarted = async (reason) => {
    starts += 1;
    t.equal(reason, 'maintenance-recovery', 'retry uses the maintenance recovery path');
    app.serverStarted = true;
  };
  try {
    await app.maintainConnections();
    t.equal(recoverCalls, 1, 'degraded output attempted recovery');
    t.equal(resets, 1, 'failed recovery resets the broken output');
    t.equal(starts, 0, 'same tick does not immediately retry');
    t.equal(app.pendingServerRebuild, false, 'rebuild request consumed by reset');
    t.equal(app.serverStarted, false, 'output remains stopped until retry floor');
    t.ok(app.nextServerRetryAt > Date.now(), 'retry floor recorded');

    await app.maintainConnections();
    t.equal(starts, 0, 'retry is not attempted before the floor');
    app.nextServerRetryAt = 0;
    await app.maintainConnections();
    t.equal(starts, 1, 'output is retried after the floor expires');
  } finally {
    app.bikeConnected = false;
    app.maintenanceInterval.cancel();
    await app.stop().catch(() => {});
    destroyTestApp(app);
  }
  t.end();
});

test('App.refreshRadioRoles() and maintenance leave the bike adapter alone while connecting', async (t) => {
  let reinits = 0;
  const app = new App({
    noble: new EventEmitter(), bike: 'bot', antEnabled: false, heartRateEnabled: false,
    bikeAdapter: 'hci0', serverAdapter: 'hci1', serverAdapters: ['hci1'],
    multiRoleInfo: TEST_MULTI_ROLE_INFO,
    healthMonitor: {on() {}, stop() {}},
    detectAdapters: () => ({adapters: ['hci1'], bikeAdapter: 'hci1', serverAdapter: 'hci1'}),
  });
  app.logger = {log() {}, warn() {}, error() {}};
  app.bikeConnectInProgress = true;
  app.pendingNobleReinit = true;
  app.reinitializeNoble = async () => { reinits += 1; };
  try {
    const changed = await app.refreshRadioRoles({reason: 'connect', force: true});
    t.equal(changed, false, 'no role change while the bike link is being established');
    t.equal(app.opts.bikeAdapter, 'hci0', 'bike adapter is not switched mid-connect');
    t.equal(app.pendingNobleReinit, true, 'rebind stays queued');

    await app.maintainConnections();
    t.equal(reinits, 0, 'maintenance does not rebind noble while connecting');
    t.equal(app.pendingNobleReinit, true, 'rebind remains pending');
  } finally {
    app.bikeConnectInProgress = false;
    app.maintenanceInterval.cancel();
    await app.stop().catch(() => {});
  }
  t.end();
});

test('App.maintainConnections() runs adapter hotplug and noble rebind between rides', async (t) => {
  let probes = 0;
  let reinits = 0;
  const app = createTestApp({
    heartRateEnabled: false,
    detectAdapters: () => { probes += 1; return {adapters: ['hci0', 'hci1']}; },
  });
  app.logger = {log() {}, warn() {}, error() {}};
  try {
    app.bikeConnected = false;
    app.bike = null;
    app.pendingNobleReinit = true;
    app.lastAdapterProbeAt = Date.now() - 60000;
    app.reinitializeNoble = async (reason) => {
      reinits += 1;
      t.equal(reason, 'adapter-hotplug', 'the rebind identifies the hotplug path');
    };
    await app.maintainConnections();
    t.equal(probes, 1, 'adapter detection runs while idle between rides');
    t.equal(reinits, 1, 'pending noble rebind runs between rides');
    t.equal(app.pendingNobleReinit, false, 'the rebind request is consumed');
  } finally {
    app.maintenanceInterval.cancel();
    await app.stop().catch(() => {});
    destroyTestApp(app);
  }
  t.end();
});

test('App.refreshRadioRoles() slows idle adapter probes after 10 minutes without a bike', async (t) => {
  const clock = sinon.useFakeTimers({now: 1700000000000});
  let probes = 0;
  const app = createTestApp({
    bikeAdapter: 'hci0',
    serverAdapter: 'hci0',
    detectAdapters: () => {
      probes += 1;
      return {adapters: ['hci0']};
    },
  });
  app.logger = {log() {}, warn() {}, error() {}};
  const start = Date.now();
  try {
    app.lastBikeDisconnectedAt = start;
    app.lastAdapterProbeAt = 0;
    await app.refreshRadioRoles({reason: 'idle-start'});
    t.equal(probes, 1, 'first idle probe runs');
    clock.tick(14999);
    await app.refreshRadioRoles({reason: 'idle-under-15s'});
    t.equal(probes, 1, 'fast idle probes are still throttled at 15s');
    clock.tick(1);
    await app.refreshRadioRoles({reason: 'idle-15s'});
    t.equal(probes, 2, 'fast idle probe runs after 15s');

    app.lastBikeDisconnectedAt = Date.now() - (10 * 60 * 1000 - 1);
    app.lastAdapterProbeAt = Date.now() - 15000;
    await app.refreshRadioRoles({reason: 'just-before-long-idle'});
    t.equal(probes, 3, '15s interval still applies just before 10 minutes');

    app.lastBikeDisconnectedAt = Date.now() - 10 * 60 * 1000;
    app.lastAdapterProbeAt = Date.now() - 59999;
    await app.refreshRadioRoles({reason: 'long-idle-early'});
    t.equal(probes, 3, 'long-idle probes wait for 60s');
    app.lastAdapterProbeAt = Date.now() - 60000;
    await app.refreshRadioRoles({reason: 'long-idle-due'});
    t.equal(probes, 4, 'long-idle probe runs after 60s');

    app.lastBikeDisconnectedAt = 0;
    app.bikeConnected = true;
    app.onBikeUnavailable('test-disconnect');
    t.equal(app.lastBikeDisconnectedAt, Date.now(), 'bike disconnect restarts the fast idle window');
  } finally {
    app.bikeConnected = false;
    app.maintenanceInterval.cancel();
    clock.restore();
    await app.stop().catch(() => {});
    destroyTestApp(app);
  }
  t.end();
});

test('App.refreshRadioRoles() throttles synchronous adapter probes during a ride', async (t) => {
  let probes = 0;
  const app = createTestApp({
    bikeAdapter: 'hci0',
    serverAdapter: 'hci0',
    detectAdapters: () => { probes += 1; return {adapters: ['hci0']}; },
  });
  app.logger = {log() {}, warn() {}, error() {}};
  try {
    app.bikeConnected = false;
    app.lastAdapterProbeAt = Date.now() - 20000;
    await app.refreshRadioRoles({reason: 'idle'});
    t.equal(probes, 1, 'idle maintenance probes after 15 s');

    app.bikeConnected = true;
    app.lastAdapterProbeAt = Date.now() - 20000;
    const changed = await app.refreshRadioRoles({reason: 'ride'});
    t.equal(changed, false, 'no role change while throttled');
    t.equal(probes, 1, 'a mid-ride probe inside 60 s is skipped');

    app.lastAdapterProbeAt = Date.now() - 61000;
    await app.refreshRadioRoles({reason: 'ride-late'});
    t.equal(probes, 2, 'the longer mid-ride window still allows a probe');
  } finally {
    app.bikeConnected = false;
    app.maintenanceInterval.cancel();
    await app.stop().catch(() => {});
    destroyTestApp(app);
  }
  t.end();
});

test('App.onBikeStats() resets the keep-alive ping during a real ride', (t) => {
  const clock = sinon.useFakeTimers();
  const app = createTestApp();
  let published = 0;
  try {
    app.publishTelemetry = () => { published += 1; };
    app.bikeConnected = true;
    app.pingInterval.reset();
    app.statsTimeout.reset();
    app.bikeDisconnectTimeout.reset();
    for (let i = 0; i < 5; i++) {
      app.onBikeStats({power: 150, cadence: 80, speed: 5});
      clock.tick(900);
    }
    t.equal(published, 5, 'only the real stats frames are published while stats keep flowing');

    clock.tick(1000);
    t.equal(published, 6, 'one keep-alive ping goes out once telemetry stops');
  } finally {
    app.bikeConnected = false;
    app.pingInterval.cancel();
    app.statsTimeout.cancel();
    app.bikeDisconnectTimeout.cancel();
    clock.restore();
    destroyTestApp(app);
  }
  t.end();
});

test('App.onBikeStats() applies powerScale and powerOffset without inventing power at zero', (t) => {
  const app = createTestApp({powerScale: 1.5, powerOffset: 12});
  try {
    app.onBikeStats({power: 100, cadence: 80, speed: 5});
    t.equal(app.power, 162, 'scale and offset apply to the first sample');
    app.onBikeStats({power: 0, cadence: 80, speed: 5});
    t.equal(app.power, 0, 'zero power is not raised by a positive offset');
    app.onBikeStats({power: -50, cadence: 80, speed: 5});
    t.equal(app.power, 0, 'negative power clamps to zero');
    app.onBikeStats({power: 100, cadence: 80, speed: 5});
    t.equal(app.power, 162, 'the calibration applies again after a stop');
  } finally {
    app.pingInterval.cancel();
    app.statsTimeout.cancel();
    app.bikeDisconnectTimeout.cancel();
    destroyTestApp(app);
  }
  t.end();
});

test('App.run() keeps a healthy bike connected when advertising fails and maintenance restores it', async (t) => {
  const logs = [];
  let connectionAttempts = 0;
  let bikeDisconnects = 0;
  let serverStarts = 0;
  const server = {
    entries: [],
    async start() {
      serverStarts += 1;
      if (serverStarts === 1) throw new Error('adapter busy');
    },
    async stop() {},
    ensureCscCapabilities() {},
    updatePower() {},
    updateCsc() {},
    updateHeartRate() {},
  };
  const app = createTestApp({
    minimumRetryDelayMs: 0,
    connectionRetryDelay: 0,
    detectAdapters: () => ({adapters: []}),
  });
  app.server = server;
  app.logger = {
    log: (...args) => logs.push(args.join(' ')),
    warn: (...args) => logs.push(args.join(' ')),
    error: (...args) => logs.push(args.join(' ')),
  };
  app.attachNobleDiagnostics = () => {};
  app.ensureBluetoothPoweredOn = async () => {};
  app.startOptionalSensors = async () => {};
  app.createBikeClient = async () => Object.assign(new EventEmitter(), {
    address: 'AA:BB:CC:DD:EE:FF',
    async connect() { connectionAttempts += 1; },
    async disconnect() { bikeDisconnects += 1; },
  });
  app.waitForRestartSignal = async () => {
    t.equal(app.bikeConnected, true, 'bike remains connected after the advertising failure');
    t.equal(app.serverStarted, false, 'advertising is known to be down');
    t.equal(connectionAttempts, 1, 'the bike was not reconnected');
    t.equal(bikeDisconnects, 0, 'the bike connection was not torn down');
    t.ok(logs.some(line => line.includes('BLE advertising failed at ride start')), 'the failure is logged');

    app.nextServerRetryAt = 0;
    await app.maintainConnections();
    t.equal(serverStarts, 2, 'maintenance retries the advertising output');
    t.equal(app.serverStarted, true, 'advertising is restored');
    t.equal(connectionAttempts, 1, 'restoring output needs no bike cycle');
    app.keepRunning = false;
  };
  try {
    await app.run();
    t.equal(serverStarts, 2, 'the server start was retried exactly once');
  } finally {
    app.keepRunning = false;
    await app.stop().catch(() => {});
    destroyTestApp(app);
  }
  t.end();
});

test('App.reinitializeNoble() rebuilds the HR client on a fresh dedicated noble', async (t) => {
  const oldBikeNoble = Object.assign(new EventEmitter(), {state: 'poweredOn'});
  const freshBikeNoble = Object.assign(new EventEmitter(), {state: 'poweredOn'});
  const freshHrNoble = Object.assign(new EventEmitter(), {state: 'poweredOn'});
  const initCalls = [];
  const created = [];
  class FakeHeartRateClient extends EventEmitter {
    constructor(hrNoble, options) {
      super();
      this.noble = hrNoble;
      this.options = options;
      this.disconnect = async () => {};
      created.push(this);
    }
  }
  const app = new App({
    noble: oldBikeNoble,
    heartRateNoble: oldBikeNoble, // Startup fallback: HR lost its dedicated adapter.
    bike: 'bot',
    antEnabled: false,
    heartRateEnabled: true,
    heartRateAdapter: 'hci1',
    bikeAdapter: 'hci0',
    multiAdapter: true,
    serverAdapters: ['hci0'],
    bleMultiOutput: false,
    multiRoleInfo: TEST_MULTI_ROLE_INFO,
    serverName: 'GymSelfName',
    HeartRateClient: FakeHeartRateClient,
    healthMonitor: {on() {}, stop() {}, recordMetric() {}},
    detectAdapters: () => ({adapters: []}),
    initializeBluetooth: async (adapter) => {
      initCalls.push(adapter);
      if (adapter === 'hci1') return {noble: freshHrNoble};
      return {noble: freshBikeNoble};
    },
  });
  app.logger = {log() {}, warn() {}, error() {}};
  try {
    t.equal(created.length, 1, 'initial client starts on the fallback noble');
    await app.reinitializeNoble('test-hotplug');
    t.deepEqual(initCalls, ['hci0', 'hci1'], 'bike noble and dedicated HR noble are opened');
    t.equal(created.length, 2, 'the HR client is rebuilt');
    t.equal(created[1].noble, freshHrNoble, 'the rebuilt client uses the fresh dedicated noble');
    t.notEqual(created[1].noble, oldBikeNoble, 'the stopped old noble is never reused');
    t.deepEqual(created[1].options.excludeLocalNames, ['GymSelfName'], 'self-exclusion is preserved');
  } finally {
    app.bike = null;
    await app.stop().catch(() => {});
    destroyTestApp(app);
  }
  t.end();
});

test('App.reinitializeNoble() falls back to the new bike noble when the HR adapter cannot open', async (t) => {
  const oldBikeNoble = Object.assign(new EventEmitter(), {state: 'poweredOn'});
  const freshBikeNoble = Object.assign(new EventEmitter(), {state: 'poweredOn'});
  const logs = [];
  const created = [];
  class FakeHeartRateClient extends EventEmitter {
    constructor(hrNoble, options) {
      super();
      this.noble = hrNoble;
      this.options = options;
      this.disconnect = async () => {};
      created.push(this);
    }
  }
  const app = new App({
    noble: oldBikeNoble,
    heartRateNoble: oldBikeNoble,
    bike: 'bot',
    antEnabled: false,
    heartRateEnabled: true,
    heartRateAdapter: 'hci1',
    bikeAdapter: 'hci0',
    multiAdapter: true,
    serverAdapters: ['hci0'],
    bleMultiOutput: false,
    multiRoleInfo: TEST_MULTI_ROLE_INFO,
    HeartRateClient: FakeHeartRateClient,
    healthMonitor: {on() {}, stop() {}, recordMetric() {}},
    detectAdapters: () => ({adapters: []}),
    initializeBluetooth: async (adapter) => {
      if (adapter === 'hci1') throw new Error('adapter missing');
      return {noble: freshBikeNoble};
    },
  });
  app.logger = {
    log: (...args) => logs.push(args.join(' ')),
    warn: (...args) => logs.push(args.join(' ')),
    error: (...args) => logs.push(args.join(' ')),
  };
  try {
    await app.reinitializeNoble('test-hotplug');
    t.equal(created.length, 2, 'the HR client is rebuilt');
    t.equal(created[1].noble, freshBikeNoble, 'fallback uses the live bike noble, never the stopped one');
    t.ok(logs.some(line => line.includes('unable to open dedicated heart-rate adapter')), 'the fallback is logged');
  } finally {
    app.bike = null;
    await app.stop().catch(() => {});
    destroyTestApp(app);
  }
  t.end();
});

test('App.isAdapterUp() rejects non-hciN adapter names without invoking a shell', (t) => {
  const markerName = `gym-injection-app-${process.pid}.txt`;
  const marker = join(process.cwd(), markerName);
  if (existsSync(marker)) unlinkSync(marker);
  const app = createTestApp();
  try {
    t.equal(app.isAdapterUp(`hci0 & echo pwn>${markerName}`), false, 'malicious name is rejected');
    t.notOk(existsSync(marker), 'no shell command was executed');
  } finally {
    app.maintenanceInterval.cancel();
    if (existsSync(marker)) unlinkSync(marker);
    destroyTestApp(app);
  }
  t.end();
});
