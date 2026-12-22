import {EventEmitter} from 'events';

import test from '../support/tape.js';
import sinon from '../support/sinon.js';
import {App, resolveServerAdapters} from '../../app/app.js';
import {options as cliOptions} from '../../app/cli-options.js';
import {resolveAntOptions} from '../../app/ant-options.js';
import {DEFAULT_NAME as DEFAULT_SERVER_NAME} from '../../servers/ble/index.js';
import {chooseAdapterRoles} from '../../util/adapter-detect.js';
import {createBikeClient} from '../../bikes/index.js';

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
    ...overrides,
  });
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

test('App.onHeartRate() ignores heart-rate updates before the BLE server exists', (t) => {
  const app = createTestApp();
  try {
    t.doesNotThrow(() => {
      app.onHeartRate(123);
    }, 'heart-rate updates before BLE startup are ignored');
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

test('App.connectHeartRateSensor() does not double-attach the heart-rate listener', async (t) => {
  const app = createTestApp();
  const hrClient = new EventEmitter();
  hrClient.connect = async () => {};
  hrClient.disconnect = async () => {};
  try {
    app.hrClient = hrClient;
    app.hrClient.on('heartRate', app.onHeartRateBound);

    await app.connectHeartRateSensor();

    const listenerCount = app.hrClient.listeners('heartRate')
      .filter(listener => listener === app.onHeartRateBound)
      .length;
    t.equal(listenerCount, 1, 'heart-rate handler remains attached once');
  } finally {
    destroyTestApp(app);
  }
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
    healthMonitor: {on() {}, stop() {}}});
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
    bikeAdapter: 'hci0', serverAdapter: 'hci0', serverAdapters: ['hci0'],
    healthMonitor: {on() {}, stop() {}},
    detectAdapters: () => ({adapters: ['hci0', 'hci1']}),
  });
  app.logger = {log() {}, warn() {}, error() {}};
  try {
    app.serverAdapters = ['hci0'];
    app.opts.serverAdapters = ['hci0'];
    app.opts.serverAdapter = 'hci0';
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
    bikeAdapter: 'hci0', serverAdapter: 'hci0', serverAdapters: ['hci0'],
    serverAdapterExplicit: true, bleMultiOutput: false,
    healthMonitor: {on() {}, stop() {}},
    detectAdapters: () => ({adapters: ['hci0', 'hci1']}),
  });
  app.logger = {log() {}, warn() {}, error() {}};
  try {
    app.serverAdapters = ['hci0'];
    app.opts.serverAdapters = ['hci0'];
    const changed = await app.refreshRadioRoles({reason: 'test', force: true});
    t.equal(changed, false, 'a user-selected adapter is never overridden by hotplug');
    t.deepEqual(app.serverAdapters, ['hci0'], 'the configured adapter stays');
  } finally {
    await app.stop().catch(() => {});
  }
  t.end();
});

test('App.maintainConnections() restores advertising that failed to start during a ride', async t => {
  const app = new App({
    noble: new EventEmitter(), bike: 'bot', antEnabled: false, heartRateEnabled: false,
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

test('App enables heart-rate output independently from external sensor scanning', (t) => {
  const singleAuto = createTestApp({heartRateEnabled: undefined, multiAdapter: false});
  const disabled = createTestApp({heartRateEnabled: false, multiAdapter: false});
  const bikeSource = createTestApp({heartRateEnabled: true, multiAdapter: true, heartRateSource: 'bike'});
  const sensorSource = createTestApp({multiAdapter: false, heartRateSource: 'sensor'});
  try {
    t.equal(singleAuto.heartRateOutputEnabled, true, 'auto output is enabled even on one adapter');
    t.equal(singleAuto.heartRateAutoPreference, false, 'single-adapter auto mode does not scan for BLE HR');
    t.equal(singleAuto.hrClient, null, 'no external HR client without a second adapter');
    t.equal(disabled.heartRateOutputEnabled, false, 'heartRateEnabled false disables output');
    t.equal(disabled.hrClient, null, 'disabled HR has no client');
    t.equal(bikeSource.heartRateOutputEnabled, true, 'bike source keeps HR output enabled');
    t.equal(bikeSource.hrClient, null, 'bike source does not scan for BLE HR');
    t.ok(sensorSource.hrClient, 'sensor source opts into BLE HR scanning on one adapter');
  } finally {
    destroyTestApp(singleAuto);
    destroyTestApp(disabled);
    destroyTestApp(bikeSource);
    destroyTestApp(sensorSource);
  }
  t.end();
});

test('App merges console and BLE heart rate according to heartRateSource', (t) => {
  let clock = 100;
  const updates = [];
  const latest = () => updates[updates.length - 1];
  const app = createTestApp({monotonicNow: () => clock, heartRateSource: 'auto'});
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
