/**
 * Main Application Entry Point
 *
 * This file coordinates all the major components of the Gymnasticon system:
 * - Bluetooth (BLE) server for connecting to fitness apps
 * - ANT+ server for older fitness devices
 * - Bike connections (Flywheel, Peloton, etc)
 * - Heart rate monitoring
 * - Simulation capabilities for testing
 */

// Core server components
import {execFileSync} from 'child_process'; // Spawn lightweight system probes (hciconfig) without a shell.
import {existsSync} from 'fs';
import {GymnasticonServer} from '../servers/ble/index.js';
import {MultiBleServer} from '../servers/ble/multi-server.js';
import {AntServer} from '../servers/ant/index.js';

// Bike and sensor integrations
import {createBikeClient, getBikeTypes} from '../bikes/index.js';
import {HeartRateClient} from '../hr/heart-rate-client.js';
import {SpeedSensorClient} from '../speed/speed-sensor-client.js';
import {CadenceSensorClient} from '../cadence/cadence-sensor-client.js';
import {MetricsProcessor} from '../util/metrics-processor.js';
import {HealthMonitor} from '../util/health-monitor.js';
import {BluetoothConnectionManager} from '../util/connection-manager.js';
import {initializeBluetooth} from '../util/noble-wrapper.js';
import {initializeBleno} from '../util/bleno-wrapper.js';
import {stopBluetoothStack} from '../util/bluetooth-shutdown.js';
import {ScanCoordinator} from '../util/scan-coordinator.js';
import {startScanningBounded} from '../util/ble-scan.js';
import {normalizeAdapterId, normalizeAdapterName} from '../util/adapter-id.js';
import {detectAdapters, isHciAdapterName} from '../util/adapter-detect.js';
import {isSingleAdapterMultiRoleCapable} from '../util/hardware-info.js';

// Utility modules
import {Simulation} from './simulation.js'; // Simulation helper for bot mode and testing.
import {Timer} from '../util/timer.js'; // Shared timer utility that handles repeating and one-shot events.
import {Logger} from '../util/logger.js'; // Lightweight logger abstraction.
import {createAntStick} from '../util/ant-stick.js'; // Factory for gd-ant-plus sticks.
import {estimateSpeedMps} from '../util/speed-estimator.js'; // Helper that estimates speed when bikes do not report it.
import {monotonicSeconds} from '../util/time.js'; // Never-stepped clock for revolution timing (immune to NTP/system clock steps).
import {releaseUntrackedLinks} from '../util/stale-links.js';
import {loadDependency, toDefaultExport} from '../util/optional-deps.js'; // Optional dependency loader with stub fallback support.
import {defaults as sharedDefaults} from './defaults.js'; // Lightweight defaults kept separate so CLI can set env vars before loading Bluetooth deps.

const nobleModule = loadDependency('@abandonware/noble', '../../stubs/noble.cjs', import.meta);
const nobleDefault = toDefaultExport(nobleModule);
const debugModule = loadDependency('debug', '../../stubs/debug.cjs', import.meta);
const debug = toDefaultExport(debugModule);

const debuglog = debug('gym:app:app');
const DEFAULT_SENSOR_DISCOVERY_DELAY_MS = 1000;
const DEFAULT_SENSOR_RETRY_DELAY_MS = 60000;
const DEFAULT_SENSOR_MAX_RETRY_DELAY_MS = 300000;
const MAX_INTEGRATION_SECONDS = 30; // Longest cadence/speed gap we integrate in one step (guard against unit mistakes and clock jumps).
const ADAPTER_PROBE_MIN_INTERVAL_MS = 15000; // How often idle maintenance re-detects radios, so a late USB dongle is picked up.
const ADAPTER_PROBE_IDLE_FAST_WINDOW_MS = 10 * 60 * 1000; // Keep fast idle probes for 10 minutes after the last bike disconnect.
const ADAPTER_PROBE_IDLE_INTERVAL_MS = 60000; // Slower idle radio probe after a long break.
const ADAPTER_PROBE_RIDE_INTERVAL_MS = 60000; // Throttle the synchronous sysfs/hciconfig probe while a ride is live.
const SERVER_RETRY_MIN_INTERVAL_MS = 15000; // Floor between automatic attempts to restore a missing BLE output.
const ANT_PRESENCE_PROBE_INTERVAL_MS = 10000; // Throttle mid-ride ANT+ USB stick presence checks.
const ANT_STARTUP_TIMEOUT_MS = 15000; // Close and retry a stick whose init handshake never completes.
const ANT_RETRY_MAX_DELAY_MS = 5 * 60 * 1000; // Cap exponential ANT+ retry backoff at 5 minutes.
const ANT_RETRY_SUMMARY_INTERVAL_MS = 10 * 60 * 1000; // Throttle repeated ANT+ failure summaries.
const BIKE_WAIT_LOG_INTERVAL_MS = 10 * 60 * 1000; // Repeat idle bike-wait summaries at most every 10 minutes.
const BIKE_WAIT_LONG_IDLE_MS = 20 * 60 * 1000; // Slow bike scans after 20 minutes of continuous waiting.
const BIKE_WAIT_LONG_RETRY_DELAY_MS = 20000; // Long-idle gap between bike scans.
const DISCOVERY_WATCHDOG_MARGIN_MS = 5000; // Give autodetect fallback a margin for event-loop stalls after its scan window.
const DEFAULT_BIKE_CONNECT_TIMEOUT_SECONDS = 30; // Safe fallback when bikeConnectTimeout is 0/negative/invalid.
const HEART_RATE_STALE_SECONDS = 10; // External BLE heart-rate readings older than this fall back to console heart rate in auto mode.
const EXTERNAL_SENSOR_STALE_SECONDS = 5; // Optional BLE speed/cadence readings older than this are ignored.
const STATS_LOG_INTERVAL_SECONDS = 5; // Throttle per-sample stats lines so a Pi Zero journal is not flooded.

export function resolveBikeConnectTimeoutSeconds(value) {
  // 0/negative/NaN used to disable the watchdog and let a hung bike.connect()
  // block the ride loop forever. Treat unusable values as "use the default".
  if (typeof value !== 'number' && typeof value !== 'string') {
    return DEFAULT_BIKE_CONNECT_TIMEOUT_SECONDS;
  }
  const seconds = Number(value);
  if (!Number.isFinite(seconds) || seconds <= 0) {
    return DEFAULT_BIKE_CONNECT_TIMEOUT_SECONDS;
  }
  return seconds;
}

function normalizeHeartRateSource(value) {
  const normalized = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (normalized === 'bike' || normalized === 'console' || normalized === 'keiser') {
    return 'bike';
  }
  if (normalized === 'sensor' || normalized === 'strap' || normalized === 'watch' || normalized === 'external' || normalized === 'ble') {
    return 'sensor';
  }
  return 'auto';
}

export {getBikeTypes};
export const defaults = sharedDefaults;

/**
 * Gymnasticon App.
 *
 * Converts the Flywheel indoor bike's non-standard data protocol into the
 * standard Bluetooth Cycling Power Service so the bike can be used with
 * apps like Zwift.
 */
export class App {
  constructor(options = {}) {
    const opts = { ...defaults, ...options };
    this.opts = opts;
    this.createBikeClient = opts.createBikeClient || createBikeClient; // Allow tests to inject deterministic bike discovery/connection behavior.
    this.SpeedSensorClient = opts.SpeedSensorClient || SpeedSensorClient; // Optional accessory client injection for tests.
    this.CadenceSensorClient = opts.CadenceSensorClient || CadenceSensorClient;
    this.sleep = opts.sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms))); // Keep retry backoff overridable so tests do not wait in real time.
    this.minimumRetryDelayMs = Number.isFinite(opts.minimumRetryDelayMs) ? Number(opts.minimumRetryDelayMs) : 1000; // Production keeps a one-second floor; tests can lower it explicitly.
    this.sensorDiscoveryDelayMs = Number.isFinite(opts.sensorDiscoveryDelayMs)
      ? Math.max(0, Number(opts.sensorDiscoveryDelayMs))
      : DEFAULT_SENSOR_DISCOVERY_DELAY_MS;
    this.keepRunning = true; // Main run loop flag so graceful shutdowns and tests can stop the reconnect loop cleanly.
    this.startupCancellations = new Set();

    this.logger = new Logger();
    this.noble = opts.noble || nobleDefault;
    this.heartRateNoble = opts.heartRateNoble || this.noble;
    this.heartRateAdapter = normalizeAdapterName(opts.heartRateAdapter) || opts.heartRateAdapter;
    this.HeartRateClient = opts.HeartRateClient || HeartRateClient; // Injectable for tests that assert wiring.
    this.initializeBluetooth = opts.initializeBluetooth || initializeBluetooth; // Injectable radio opener for reinit tests.
    this.bikeConnectTimeoutSeconds = resolveBikeConnectTimeoutSeconds(opts.bikeConnectTimeout);
    this.metricsProcessor = opts.metricsProcessor || new MetricsProcessor({ smoothingFactor: opts.powerSmoothing });
    this.healthMonitor = opts.healthMonitor || new HealthMonitor(opts.healthCheckInterval);
    this.connectionManager =
      opts.connectionManager ||
      new BluetoothConnectionManager(this.noble, {
        timeout: opts.connectionTimeout,
        maxRetries: opts.connectionRetries,
      });

    // Teaching note: optional sensor clients share the radio with each other
    // (and with bike discovery), so one refcounted scan owner per noble
    // instance decides when the native scan actually starts and stops.
    this.scanCoordinator = opts.scanCoordinator || new ScanCoordinator(this.noble, {logger: this.logger});
    this.hrScanCoordinator = null; // Only used when heart rate runs on its own adapter.

    this.powerScale = opts.powerScale;
    this.powerOffset = opts.powerOffset;
    this.power = 0; // Track the latest scaled power value in watts.
    this.currentCadence = 0; // Track the most recent cadence in RPM for ping updates and ANT+.
    this.currentSpeed = 0; // Most recent speed in m/s, forwarded to FE-C and telemetry outputs.
    this.heartRateSource = normalizeHeartRateSource(opts.heartRateSource); // auto | bike | sensor
    this.heartRatePreference = typeof opts.heartRateEnabled === 'boolean'
      ? opts.heartRateEnabled
      : (opts.heartRateDevice && String(opts.heartRateDevice).trim() ? true : null);
    const heartRatePolicy = this.resolveHeartRateOutputPolicy();
    this.heartRateBleOutputEnabled = heartRatePolicy.bleEnabled;
    this.antHrmMode = heartRatePolicy.antHrmMode; // off | eager | lazy
    this.antHrmLatchOpen = false;
    this.externalHeartRate = null; // {value, at (seconds)} from a BLE strap/watch.
    this.bikeHeartRate = null; // {value, at (seconds)} from console broadcast (for example Keiser).
    this.speedOptions = { ...defaults.speedFallback, ...(opts.speedFallback || {}) }; // Merge caller overrides with sensible defaults for speed estimation.
    this.monotonicNow = typeof opts.monotonicNow === 'function' ? opts.monotonicNow : monotonicSeconds; // Seconds clock for kinematics; injectable for tests.
    this.kinematics = { // Maintain cumulative wheel/crank state for CSC notifications.
      lastTimestamp: null, // Last time we integrated cadence/speed samples.
      timeline: 0, // Internal kinematics clock (seconds): only ever advances by each sample's clamped gap.
      crankRevolutions: 0, // Floating-point accumulator for crank revolutions so we can wrap at 16 bits cleanly.
      wheelRevolutions: 0, // Floating-point accumulator for wheel revolutions (32-bit field in BLE spec).
      lastCrankEventTimestamp: 0, // BLE "last crank event time" should only advance when a new crank revolution is observed.
      lastWheelEventTimestamp: 0 // BLE "last wheel event time" should only advance when a new wheel revolution is observed.
    };
    this.crank = { timestamp: 0, revolutions: 0 }; // BLE-friendly crank snapshot (16-bit revolutions + seconds timestamp).
    this.wheel = { timestamp: 0, revolutions: 0 }; // BLE-friendly wheel snapshot (32-bit revolutions + seconds timestamp).

    const antRequested = typeof opts.antEnabled === 'boolean' ? opts.antEnabled : Boolean(opts.antAuto ?? defaults.antAuto); // Respect explicit antEnabled, otherwise fall back to auto preference.
    this.antEnabled = antRequested; // Store the resolved ANT+ enable switch for later checks.
    this.antStickClosed = true;
    this.antStartPending = false;
    this.antStartPendingSince = 0;
    this.antStartQueued = false;
    this.antStickReleasePromise = null;
    this.antRetryDelayMs = ANT_PRESENCE_PROBE_INTERVAL_MS;
    this.antNextRetryAt = 0;
    this.antFailureCount = 0;
    this.lastAntFailureLogAt = 0;
    this.lastAntPresenceCheck = 0;
    if (this.antEnabled) { // Only create ANT+ resources when needed to avoid probing hardware unnecessarily.
      try {
        this.antStick = createAntStick(); // Create the lazy ANT+ stick interface (falls back to stubs during development).
        this.antStickClosed = false; // Track whether we have manually closed the stick to avoid double-close errors.
        this.antServer = new AntServer(this.antStick, {
          deviceId: opts.antDeviceId,
          hrmEnabled: this.antHrmMode === 'eager',
          fecEnabled: opts.antFeCEnabled !== false,
          splitSpeedCadenceEnabled: opts.antSplitSpeedCadenceEnabled !== false,
        }); // ANT+ Bicycle Power + Speed/Cadence + additive HRM/FE-C broadcaster using gd-ant-plus APIs.
      } catch (error) {
        this.logger.warn(`[gym-app] unable to initialize ANT+ support; continuing with BLE only: ${error.message}`);
        this.antEnabled = false;
        this.antStick = null;
        this.antStickClosed = true;
        this.antServer = null;
      }
    } else {
      this.antStick = null; // Mark hardware resources as absent when ANT+ broadcasting is disabled.
      this.antStickClosed = true; // Treat the stick as already closed so stopAnt does nothing.
      this.antServer = null; // No ANT+ broadcaster is created in this mode.
    }

    this.onAntStickStartup = this.onAntStickStartup.bind(this); // Bind ANT+ event handlers once so we can add/remove listeners cleanly.
    this.stopAnt = this.stopAnt.bind(this); // Bind stop helper for reuse across shutdown paths.

    if (this.antStick && typeof this.antStick.on === 'function') { // Register stick lifecycle hooks when running against real hardware.
      this.antStick.on('startup', this.onAntStickStartup);
      this.antStick.on('shutdown', this.stopAnt);
    }

    this.statsTimeout = new Timer(opts.bikeReceiveTimeout, { repeats: false });
    this.statsTimeout.on('timeout', this.onBikeStatsTimeout.bind(this));
    this.bikeDisconnectTimeout = new Timer(opts.bikeDisconnectTimeout, {repeats: false, unref: true});
    this.bikeDisconnectTimeout.on('timeout', () => this.onBikeUnavailable('bike-telemetry-lost'));
    this.receiverGrace = new Timer(opts.serverReconnectGrace, {repeats: false, unref: true});
    this.receiverGrace.on('timeout', () => {
      this.expireReceiverGrace().catch(error => this.logger.warn(`Receiver cleanup failed: ${error.message}`));
    });
    this.receiverGraceActive = false;
    this.bikeConnected = false;
    this.bikeSession = 0;
    this.maintenanceInterval = new Timer(5, {unref: true});
    this.maintenanceInterval.on('timeout', () => {
      this.maintainConnections().catch(error => this.logger.warn(`Connection recovery failed: ${error.message}`));
    });
    this.maintenanceOperation = null;
    this.bikeScanAttempts = 0;
    this.bikeWaitLogged = false;
    this.bikeWaitStartedAt = 0;
    this.lastBikeWaitLogAt = 0;
    this.hrStartOperation = null;
    this.hrRetryAt = 0;
    this.hrRetryDelayMs = 5000;
    this.lastAdapterProbeAt = 0;
    this.lastBikeDisconnectedAt = Date.now();
    this.nextServerRetryAt = 0;
    this.pendingNobleReinit = false;
    this.pendingServerRebuild = false;
    this.bikeConnectInProgress = false;
    this.bike = null;
    this.serverStopOperation = null;
    this.serverStartOperation = null;
    this.pingInterval = new Timer(opts.serverPingInterval, {unref: true});
    this.pingInterval.on('timeout', this.onPingInterval.bind(this));

    this.simulation = new Simulation({now: () => this.monotonicNow() * 1000}); // Pedal times share the kinematics clock.
    this.simulation.on('pedal', this.onPedalStroke.bind(this));

    // Heart-rate capture: enable automatically only when we know two adapters are present.
    // Teaching note: keep a bound handler so we can reuse it when rebuilding the HR client.
    this.onHeartRateBound = this.onHeartRate.bind(this);
    this.onSpeedSensorStatsBound = this.onSpeedSensorStats.bind(this);
    this.onCadenceSensorStatsBound = this.onCadenceSensorStats.bind(this);
    const heartRatePreference = this.heartRatePreference;
    const autoAllowed = Boolean(opts.multiAdapter); // Only dual-radio setups auto-enable BLE HR scanning by default.
    const externalAllowedBySource = this.heartRateSource !== 'bike';
    const heartRateClientEnabled = this.heartRateBleOutputEnabled && externalAllowedBySource &&
      (heartRatePreference === null ? (autoAllowed || this.heartRateSource === 'sensor') : heartRatePreference);
    this.heartRateAutoPreference = heartRateClientEnabled;
    if (heartRateClientEnabled) {
      if (!autoAllowed && (heartRatePreference === true || this.heartRateSource === 'sensor')) {
        this.logger.log('Heart-rate rebroadcast forced on single adapter; expect BLE contention');
      }
      const hrNoble = this.heartRateNoble;
      if (hrNoble !== this.noble) {
        this.logger.log(`Heart-rate client using dedicated adapter ${this.heartRateAdapter}`);
      }
      this.hrClient = new this.HeartRateClient(hrNoble, {
        deviceName: opts.heartRateDevice,
        serviceUuid: opts.heartRateServiceUuid,
        connectionManager: this.connectionManager,
        scanCoordinator: this.scanCoordinatorFor(hrNoble),
        excludeLocalNames: this.heartRateExcludeLocalNames(),
        scanTimeoutMs: this.sensorScanTimeoutMs(),
      });
      this.bindHeartRateClient(this.hrClient);
    } else {
      this.hrClient = null;
      if (!this.heartRateBleOutputEnabled && this.antHrmMode === 'off') {
        this.logger.log('Heart-rate rebroadcast disabled (no HR source enabled)');
      } else if (!externalAllowedBySource) {
        this.logger.log('Heart-rate source pinned to bike broadcast; BLE sensor scan disabled');
      } else {
        this.logger.log('Heart-rate sensor scan disabled (auto mode requires two adapters or supported hardware)');
      }
    }

    // Optional BLE Cycling Speed and Cadence (CSC 0x1816 / 0x2a5b) wheel data.
    // Opt-in so a single-radio Pi Zero does not scan for an accessory that is not present.
    this.speedSensorEnabled = opts.speedSensorEnabled === true;
    this.speedSensor = null;

    // Optional BLE CSC crank data (same standard CSC service/characteristic).
    this.cadenceSensorEnabled = opts.cadenceSensorEnabled === true;
    this.cadenceSensor = null;

    // Track sensor connection state for health monitoring
    this.speedSensorConnected = false;
    this.cadenceSensorConnected = false;
    this.externalSpeed = null; // {value (m/s), at (seconds)}
    this.externalCadence = null; // {value (rpm), at (seconds)}
    this.lastStatsLogAt = null;

    this.multiRoleInfo = opts.multiRoleInfo || isSingleAdapterMultiRoleCapable();
    // A user-supplied adapter list (or pinned primary) must survive hotplug refreshes.
    // A list derived from hardware detection (opts.serverAdaptersExplicit === false)
    // must stay recomputable when a dongle is added or removed.
    this.serverAdaptersExplicit = opts.serverAdaptersExplicit === true ||
      (opts.serverAdaptersExplicit !== false && normalizeAdapterList(opts.serverAdapters).length > 0) ||
      Boolean(opts.serverAdapterExplicit);
    this.serverAdapters = resolveServerAdapters(opts, this.multiRoleInfo);
    if (this.serverAdapters.length) {
      this.opts.serverAdapters = this.serverAdapters;
      this.opts.serverAdapter = this.serverAdapters[0];
    }
    this.server = null;

    if (this.healthMonitor) {
      this.healthMonitor.on('stale', this.onHealthMetricStale.bind(this));
    }

    // Teaching note: keep stable references to bike event handlers so we can
    // attach/detach listeners safely across reconnect attempts.
    this.onBikeDisconnectBound = this.onBikeDisconnect.bind(this);
    this.onBikeStatsBound = this.onBikeStats.bind(this);

    // Teaching note: track advertising separately so we can stop broadcasting
    // when the bike disconnects (per user expectation).
    this.serverStarted = false;

    // Teaching note: reconnect flow uses a small "deferred" promise so event
    // handlers can signal the main loop to restart without exiting the process.
    this.restartSignal = null;
    this.restartReason = null;
    this.pendingRestartReason = null;

    // Modern Bluetooth configuration
    // Teaching note: noble/bleno want a numeric HCI index in the env vars,
    // so convert "hci0" style names before setting them.
    this.setBikeAdapter(this.opts.bikeAdapter, 'startup');
    this.setServerAdapter(this.opts.serverAdapter, 'startup');

    // Teaching note: multi-role is only required when one adapter must both
    // scan and advertise. With two adapters, leaving this unset avoids older
    // kernel quirks.
    this.configureMultiRole();

    // Enhanced error handling
    this.fatalErrorHandled = false;
    this.errorHandler = this.handleError.bind(this);
    this.rejectionHandler = this.handleRejection.bind(this);
    // A stray rejection must not end the ride: it is logged and the service
    // keeps running. Only a genuinely uncaught exception restarts the process.
    process.on('unhandledRejection', this.rejectionHandler);
    process.on('uncaughtException', this.errorHandler);
  }

  sensorScanTimeoutMs() {
    const seconds = this.opts.sensorConnectTimeout ?? sharedDefaults.sensorConnectTimeout;
    return Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds * 1000) : 0;
  }

  bikeProfileProvidesHeartRate(profile) {
    return profile === 'keiser' || profile === 'ftms';
  }

  connectedBikeProvidesHeartRate() {
    const bike = this.bike;
    if (!bike) {
      return this.opts.bike !== 'autodetect' && this.bikeProfileProvidesHeartRate(this.opts.bike);
    }
    if (bike.supportsHeartRate === true) {
      return true;
    }
    if (bike.label === 'keiser' || bike.label === 'ftms') {
      return true;
    }
    const className = bike.constructor?.name;
    return className === 'KeiserBikeClient' || className === 'FtmsBikeClient';
  }

  resolveHeartRateOutputPolicy() {
    const antHrmAllowed = this.opts.antHrmEnabled !== false;
    if (this.heartRatePreference === false) {
      return {bleEnabled: false, antHrmMode: 'off'};
    }
    const explicit = this.heartRatePreference === true ||
      this.heartRateSource === 'sensor' ||
      this.heartRateSource === 'bike';
    if (explicit) {
      const bikeOnly = this.heartRateSource === 'bike' && this.heartRatePreference !== true;
      const bleEnabled = bikeOnly ? this.connectedBikeProvidesHeartRate() : true;
      return {
        bleEnabled,
        antHrmMode: bleEnabled && antHrmAllowed ? 'eager' : 'off',
      };
    }
    // Auto mode: BLE stays config-driven; ANT+ HRM opens lazily on the first
    // valid heart rate so a strapless console never advertises a 0 bpm sensor.
    return {
      bleEnabled: Boolean(this.opts.multiAdapter),
      antHrmMode: antHrmAllowed ? 'lazy' : 'off',
    };
  }

  bindHeartRateClient(client) {
    if (!client) {
      return;
    }
    client.on('heartRate', this.onHeartRateBound);
    client.on('discovery-timeout', () => {
      if (this.hrClient !== client) {
        return;
      }
      this.logger.warn('[HeartRate] discovery timed out; retrying automatically');
      this.hrRetryAt = Date.now() + this.hrRetryDelayMs;
      this.hrRetryDelayMs = Math.min(60000, this.hrRetryDelayMs * 2);
    });
  }

  updateHeartRateOutputForBike() {
    // Auto, sensor, and explicit auto-source policies do not depend on the bike
    // profile. Only heartRateSource: "bike" changes with the connected console.
    if (this.heartRateSource !== 'bike') {
      return this.heartRateBleOutputEnabled;
    }
    const previousBle = this.heartRateBleOutputEnabled;
    const previousAntMode = this.antHrmMode;
    const policy = this.resolveHeartRateOutputPolicy();
    this.heartRateBleOutputEnabled = policy.bleEnabled;
    this.antHrmMode = policy.antHrmMode;
    if (policy.antHrmMode !== previousAntMode) {
      this.antHrmLatchOpen = false;
      if (typeof this.antServer?.setHrmEnabled === 'function') {
        this.antServer.setHrmEnabled(policy.antHrmMode === 'eager');
      }
    }
    if (previousBle !== policy.bleEnabled) {
      if (this.server) {
        const mismatch = (this.server.entries || []).some(({server}) => Boolean(server?.hrService) !== policy.bleEnabled);
        if (mismatch) {
          this.pendingServerRebuild = true;
        }
      }
      this.logger.log(`[gym-app] heart-rate rebroadcast ${policy.bleEnabled ? 'enabled' : 'disabled'} for connected bike`);
    }
    return policy.bleEnabled;
  }

  async initializeBleServers() {
    if (this.server) {
      return;
    }
    // Pick up a radio that appeared after the roles were resolved (USB dongle
    // enumerating late) before opening any bindings.
    await this.refreshRadioRoles({reason: 'initialize-servers', force: true});
    const adapters = this.serverAdapters?.length
      ? this.serverAdapters
      : [this.opts.serverAdapter].filter(Boolean);
    if (!adapters.length) {
      throw new Error('No BLE adapters configured for advertising');
    }

    const entries = [];
    try {
      for (const adapter of adapters) {
        const createServer = async (forceNewInstance = true) => {
          if (!this.keepRunning) throw new Error('BLE startup cancelled');
          const {bleno} = await initializeBleno(adapter, {forceNewInstance});
          if (!this.keepRunning) {
            stopBluetoothStack(bleno);
            throw new Error('BLE startup cancelled');
          }
          return new GymnasticonServer(bleno, this.opts.serverName, {
            includeHeartRate: this.heartRateBleOutputEnabled,
          });
        };
        // Always start from a fresh bleno module instance. The require-cached
        // bleno export is a singleton whose HCI socket is stopped when the old
        // binding is retired, so a rebuild must never be handed that instance.
        const server = await createServer(true);
        entries.push({adapter, server, createServer});
      }
    } catch (error) {
      for (const {server} of entries) {
        // retire() keeps the "never reuse a half-open binding" invariant;
        // stopBluetoothStack() alone would leave the server startable again.
        if (typeof server.retire === 'function') server.retire();
        else stopBluetoothStack(server.bleno);
      }
      throw error;
    }
    this.server = new MultiBleServer(entries, this.logger);
    this.serverAdapters = adapters;
    this.opts.serverAdapters = adapters;
    this.opts.serverAdapter = adapters[0];
    this.configureMultiRole();

    const adapterLabel = adapters.join(', ');
    this.logger.log(`[gym-app] BLE server adapters: ${adapterLabel}`);
    if (
      this.multiRoleInfo?.capable &&
      this.opts.bikeAdapter &&
      adapters.map(adapter => normalizeAdapterName(adapter) || adapter).includes(normalizeAdapterName(this.opts.bikeAdapter) || this.opts.bikeAdapter) &&
      adapters.length > 1
    ) {
      const model = this.multiRoleInfo.model ? ` (${this.multiRoleInfo.model})` : '';
      this.logger.log(`[gym-app] BLE mirror enabled on bike adapter [${this.multiRoleInfo.reason}]${model}`);
    }
  }

  async ensureServerStarted(reason = 'unspecified') {
    // One start at a time: the run loop and the maintenance tick can both ask
    // for advertising while it is still down, and a second initialisation
    // would replace the server and leak the first set of bindings.
    if (this.serverStartOperation) return this.serverStartOperation;
    const operation = this.startServerOnce(reason);
    this.serverStartOperation = operation;
    try {
      return await operation;
    } finally {
      if (this.serverStartOperation === operation) this.serverStartOperation = null;
    }
  }

  hasConnectedCentral() {
    const entries = this.server?.activeEntries || this.server?.entries || [];
    return entries.some(({server}) => (server?.connectionCount || 0) > 0);
  }

  currentServerAdaptersPresent() {
    const entries = this.server?.activeEntries || this.server?.entries || [];
    const current = entries
      .map(({adapter}) => normalizeAdapterName(adapter) || adapter)
      .filter(Boolean);
    if (!current.length) {
      return true;
    }
    if (typeof this.opts.adapterExists === 'function') {
      try {
        return current.every(adapter => Boolean(this.opts.adapterExists(adapter)));
      } catch (_error) {
        return true; // Probe errors cannot prove the adapter vanished.
      }
    }
    const sysfsDir = '/sys/class/bluetooth';
    if (!existsSync(sysfsDir)) {
      return true; // Dev machine without sysfs; cannot prove the adapter vanished.
    }
    try {
      return current.every(adapter => existsSync(`${sysfsDir}/${adapter}`));
    } catch (_error) {
      return true;
    }
  }

  shouldDeferServerRebuild() {
    return Boolean(
      this.serverStarted &&
      this.pendingServerRebuild &&
      this.hasConnectedCentral() &&
      this.currentServerAdaptersPresent()
    );
  }

  /**
   * @param {string} reason - short reason for logs.
   * @returns {Promise<void>}
   * @private
   */
  async startServerOnce(reason) {
    await this.serverStopOperation;
    if (this.serverStarted && !this.pendingServerRebuild) {
      return; // Teaching note: skip work when advertising is already live.
    }
    if (this.pendingServerRebuild) {
      if (this.shouldDeferServerRebuild()) {
        this.logger.log('[gym-app] deferring BLE output rebuild while a central is connected');
        return;
      }
      // Adapter roles or service selection changed while an output was live;
      // the entries still point at the old configuration, so replace them.
      this.pendingServerRebuild = false;
      await this.resetBleServers();
    }
    if (!this.server) {
      await this.initializeBleServers();
    }
    if (!this.keepRunning) return;
    this.logger.log(`[gym-app] starting BLE server (${reason})`);
    // Teaching note: bleno throws if the adapter cannot advertise; we let the
    // caller decide how to retry.
    await this.server.start();
    if (!this.keepRunning) {
      await this.server.stop();
      return;
    }
    this.serverStarted = true;
    this.maintenanceInterval.reset();
    this.logger.log('[gym-app] BLE server advertising');
  }

  /**
   * Start advertising after a bike connects without tearing down a healthy
   * bike when the radio refuses to advertise. Maintenance retries the output.
   * @param {string} reason - short reason for logs.
   * @returns {Promise<boolean>} true when advertising is live.
   * @private
   */
  async startAdvertisingForRide(reason = 'bike-connected') {
    try {
      await this.ensureServerStarted(reason);
      return true;
    } catch (error) {
      this.serverStarted = false;
      this.nextServerRetryAt = 0; // Let the next maintenance tick retry the output.
      this.logger.warn(
        `[gym-app] BLE advertising failed at ride start; keeping the bike connection and retrying output: ${error.message}`
      );
      return false;
    }
  }

  setBikeAdapter(adapter, reason = 'unspecified') {
    // Teaching note: normalize adapter names so "hci0" becomes "0", which
    // noble understands when it parses the environment variable.
    const adapterId = normalizeAdapterId(adapter);
    if (adapterId === undefined) {
      this.logger.log('[gym-app] unable to normalize bike adapter ID:', adapter);
      return false;
    }
    const normalizedName = normalizeAdapterName(adapter) || adapter;
    this.opts.bikeAdapter = normalizedName;
    process.env['NOBLE_HCI_DEVICE_ID'] = adapterId;
    // Teaching note: changing the bike adapter can affect whether we need
    // multi-role (single vs dual adapter), so recompute it here too.
    this.configureMultiRole();
    this.logger.log(`[gym-app] bike adapter set to ${normalizedName} (id=${adapterId}) [${reason}]`);
    return true;
  }

  setServerAdapter(adapter, reason = 'unspecified') {
    // Teaching note: bleno uses a separate env var but the same numeric HCI index.
    const adapterId = normalizeAdapterId(adapter);
    if (adapterId === undefined) {
      this.logger.log('[gym-app] unable to normalize server adapter ID:', adapter);
      return false;
    }
    const normalizedName = normalizeAdapterName(adapter) || adapter;
    this.opts.serverAdapter = normalizedName;
    if (Array.isArray(this.serverAdapters) && this.serverAdapters.length) {
      const nextAdapters = [normalizedName, ...this.serverAdapters.filter(item => item && item !== normalizedName)];
      this.serverAdapters = nextAdapters;
      this.opts.serverAdapters = nextAdapters;
    }
    process.env['BLENO_HCI_DEVICE_ID'] = adapterId;
    // Teaching note: changing the server adapter can flip us between single
    // and dual adapter mode, so recompute multi-role here as well.
    this.configureMultiRole();
    this.logger.log(`[gym-app] server adapter set to ${normalizedName} (id=${adapterId}) [${reason}]`);
    return true;
  }

  configureMultiRole() {
    // Teaching note: only enable multi-role when one adapter must both scan
    // (central) and advertise (peripheral). Dual-adapter setups do not need it.
    const serverAdapters = this.serverAdapters?.length
      ? this.serverAdapters
      : [this.opts.serverAdapter].filter(Boolean);
    const normalizedBike = normalizeAdapterName(this.opts.bikeAdapter) || this.opts.bikeAdapter;
    const normalizedServers = serverAdapters
      .map(adapter => normalizeAdapterName(adapter) || adapter)
      .filter(Boolean);
    const sameAdapter = Boolean(
      normalizedBike &&
      normalizedServers.includes(normalizedBike)
    );
    if (sameAdapter) {
      process.env['NOBLE_MULTI_ROLE'] = '1';
    } else {
      delete process.env['NOBLE_MULTI_ROLE'];
    }
    const serverLabel = serverAdapters.length ? serverAdapters.join(',') : this.opts.serverAdapter;
    this.logger.log(`[gym-app] multi-role ${sameAdapter ? 'enabled' : 'disabled'} (bike=${this.opts.bikeAdapter} server=${serverLabel})`);
  }

  attachNobleDiagnostics() {
    // Teaching note: log noble warnings/errors once per instance so we can
    // see why the adapter stays in "unknown" state.
    if (!this.noble || this.noble.__gymnasticonDiagnosticsAttached) {
      return;
    }
    this.noble.__gymnasticonDiagnosticsAttached = true;
    this.noble.on('warning', (message) => {
      this.logger.log('[gym-app] noble warning:', message);
    });
    this.noble.on('error', (error) => {
      this.logger.error('[gym-app] noble error:', error);
    });
    this.noble.on('stateChange', (nextState) => {
      this.logger.log(`[gym-app] noble stateChange event: ${nextState}`);
    });
  }

  getFallbackAdapters() {
    // Teaching note: we only attempt fallback adapters on Linux where the
    // sysfs discovery is available.
    try {
      const detection = detectAdapters();
      const adapters = detection.adapters || [];
      return adapters.filter((name) => name && name !== this.opts.bikeAdapter);
    } catch (_error) {
      return [];
    }
  }

  async stopServerAdvertising(reason = 'unspecified') {
    if (this.serverStopOperation) return this.serverStopOperation;
    if (typeof this.server?.stop !== 'function') return;
    const starting = this.server.entries?.some(({server}) => server.state === 'starting' || server.state === 'started');
    if (!this.serverStarted && !starting) return;
    this.logger.log(`[gym-app] stopping BLE server (${reason})`);
    this.serverStarted = false;
    const operation = this.server.stop();
    this.serverStopOperation = operation;
    try {
      await operation;
      this.logger.log('[gym-app] BLE server stopped');
    } finally {
      if (this.serverStopOperation === operation) this.serverStopOperation = null;
    }
  }

  zeroBikeMetrics() {
    this.stopPedalSimulation();
    this.metricsProcessor.reset?.();
    this.power = 0;
    this.currentCadence = 0;
    this.currentSpeed = 0;
    this.bikeHeartRate = null;
    this.kinematics.lastTimestamp = null;
    this.publishHeartRate();
    this.publishTelemetry();
  }

  holdReceiverDuringReconnect() {
    if (this.receiverGraceActive || (!this.serverStarted && !this.antServer?.isRunning)) return;
    this.receiverGraceActive = true;
    if (this.receiverGrace.interval > 0) this.receiverGrace.reset();
    else this.expireReceiverGrace().catch(error => this.logger.warn(`Receiver cleanup failed: ${error.message}`));
  }

  async expireReceiverGrace() {
    if (!this.receiverGraceActive || this.bikeConnected) return;
    this.receiverGraceActive = false;
    this.stopAnt();
    this.pingInterval.cancel();
    await this.stopServerAdvertising('bike-reconnect-grace-expired');
    // Maintenance must keep running between rides: adapter hotplug detection
    // and the noble rebind are exactly what is needed after advertising stops.
    if (!this.maintenanceInterval._timeout) {
      this.maintenanceInterval.reset();
    }
  }

  isBikeWaitingError(error) {
    if (!error || error.code === 'BLE_CONNECTION_CLEANUP_FAILED') {
      return false;
    }
    const message = String(error.message || error);
    return /unable to find .*bike/i.test(message) || /bike discovery watchdog expired/i.test(message);
  }

  logBikeWaiting(error, retryDelayMs) {
    this.bikeScanAttempts += 1;
    const now = Date.now();
    if (!this.bikeWaitLogged) {
      this.bikeWaitLogged = true;
      this.bikeWaitStartedAt = now;
      this.lastBikeWaitLogAt = now;
      this.logger.log(
        `waiting for the bike: ${error.message || error}; retrying in ${retryDelayMs / 1000}s (adjust with --connection-retry-delay)`
      );
      return;
    }
    if (now - this.lastBikeWaitLogAt >= BIKE_WAIT_LOG_INTERVAL_MS) {
      this.lastBikeWaitLogAt = now;
      const scans = this.bikeScanAttempts;
      this.logger.log(`waiting for the bike (${scans} scan attempt${scans === 1 ? '' : 's'} since the last connection)`);
    }
  }

  setAntStartPending() {
    this.antStartPending = true;
    this.antStartPendingSince = Date.now();
  }

  clearAntStartPending() {
    this.antStartPending = false;
    this.antStartPendingSince = 0;
  }

  resetAntRetryBackoff() {
    this.antRetryDelayMs = ANT_PRESENCE_PROBE_INTERVAL_MS;
    this.antNextRetryAt = 0;
    this.antFailureCount = 0;
    this.lastAntFailureLogAt = 0;
  }

  noteAntFailure(logFirstFailure) {
    this.antFailureCount += 1;
    const now = Date.now();
    const retryDelay = this.antRetryDelayMs;
    this.antNextRetryAt = now + retryDelay;
    this.antRetryDelayMs = Math.min(ANT_RETRY_MAX_DELAY_MS, retryDelay * 2);
    if (this.antFailureCount === 1) {
      this.lastAntFailureLogAt = now;
      if (typeof logFirstFailure === 'function') {
        logFirstFailure();
      }
      return;
    }
    if (now - this.lastAntFailureLogAt >= ANT_RETRY_SUMMARY_INTERVAL_MS) {
      this.lastAntFailureLogAt = now;
      this.logger.warn(
        `[gym-app] ANT+ still unavailable (${this.antFailureCount} attempts); retrying every ${Math.round(retryDelay / 1000)}s`
      );
    }
  }

  async maintainAntOutput() {
    if (!this.antEnabled || !this.antStick || !this.antServer) return;
    const now = Date.now();
    if (
      this.antStartPending &&
      this.antStartPendingSince > 0 &&
      now - this.antStartPendingSince >= ANT_STARTUP_TIMEOUT_MS
    ) {
      this.stopAnt();
      this.noteAntFailure(() => this.logger.warn('ANT+ stick did not finish starting; closing it to retry'));
      return;
    }
    if (this.antServer.isRunning) {
      if (now - this.lastAntPresenceCheck < ANT_PRESENCE_PROBE_INTERVAL_MS) return;
      this.lastAntPresenceCheck = now;
      let present = true;
      try {
        present = typeof this.antStick.probePresence === 'function'
          ? this.antStick.probePresence()
          : this.antStick.is_present();
      } catch (error) {
        this.logger.warn(`ANT+ presence probe failed: ${error.message}`);
        return;
      }
      if (!present) {
        this.logger.warn('[gym-app] ANT+ stick disappeared; stopping ANT+ output');
        this.stopAnt();
      }
      return;
    }
    if (this.antStartPending || this.antStartQueued || this.antStickReleasePromise) {
      return;
    }
    if (this.antStick.opened === true) {
      this.logger.log('[gym-app] ANT+ stick is open but not running; closing it before retry');
      this.stopAnt();
      return;
    }
    if (now < this.antNextRetryAt) {
      return;
    }
    if (now - this.lastAntPresenceCheck < ANT_PRESENCE_PROBE_INTERVAL_MS) return;
    this.lastAntPresenceCheck = now;
    let present = false;
    try {
      present = Boolean(this.antStick.is_present());
    } catch (error) {
      this.logger.warn(`ANT+ presence probe failed: ${error.message}`);
      return;
    }
    if (!present) return;
    if (this.antFailureCount === 0) {
      this.logger.log('[gym-app] ANT+ stick appeared; starting ANT+ output');
    }
    this.startAnt();
  }

  async maintainConnections() {
    if (!this.keepRunning || this.maintenanceOperation) return;
    const operation = (async () => {
      // A dongle that enumerated after boot changes which radios should be
      // used, so re-detect before deciding whether an output needs repair.
      // Skip while a start is in flight so maintenance cannot reset the
      // bindings that startServerOnce() is currently opening.
      if (!this.serverStartOperation) {
        await this.refreshRadioRoles({reason: 'maintenance'});
      }
      if (!this.keepRunning) return;
      if (this.pendingNobleReinit && !this.bikeConnected && !this.bike && !this.bikeConnectInProgress) {
        // The configured bike radio vanished and was replaced; rebind noble so
        // the next discovery scans the radio that actually exists.
        this.pendingNobleReinit = false;
        await this.reinitializeNoble('adapter-hotplug');
        if (!this.keepRunning) return;
      }
      if (this.bikeConnected && !this.serverStopOperation && !this.serverStartOperation) {
        if (this.serverStarted) {
          const entries = this.server?.entries || [];
          const needsRepair = Boolean(this.server?.degraded) || entries.some(({server}) =>
            server?.retired || server?.needsRecovery ||
            (server?.state && server.state !== 'started' && server.state !== 'starting'));
          if (needsRepair) {
            const recovered = typeof this.server?.recover === 'function'
              ? await this.server.recover()
              : false;
            if (recovered === false) {
              this.logger.warn('[gym-app] BLE advertising has no healthy adapter; rebuilding output');
              this.pendingServerRebuild = false;
              await this.resetBleServers();
              this.nextServerRetryAt = Date.now() + SERVER_RETRY_MIN_INTERVAL_MS;
            }
          }
          if (this.serverStarted && this.pendingServerRebuild && !this.shouldDeferServerRebuild()) {
            const rebuildReason = this.hasConnectedCentral() ? 'adapter-missing' : 'central-disconnected';
            this.logger.log(`[gym-app] applying queued BLE output rebuild (${rebuildReason})`);
            this.pendingServerRebuild = false;
            await this.resetBleServers();
            try {
              await this.ensureServerStarted(`queued-rebuild-${rebuildReason}`);
            } catch (error) {
              this.logger.warn(`[gym-app] queued BLE output rebuild failed; retrying: ${error.message}`);
              this.nextServerRetryAt = Date.now() + SERVER_RETRY_MIN_INTERVAL_MS;
            }
          }
          // A healthy live output stays connected across adapter role changes
          // while a central is connected; maintenance applies the queued rebuild
          // after the central disconnects or the live adapter disappears.
        } else if (Date.now() >= this.nextServerRetryAt) {
          // Every output failed during the ride; restore one without waiting
          // for another bike cycle.
          this.nextServerRetryAt = Date.now() + SERVER_RETRY_MIN_INTERVAL_MS;
          await this.ensureServerStarted('maintenance-recovery');
        }
      }
      if (!this.keepRunning || !this.bikeConnected) return;
      await this.maintainAntOutput();
      if (!this.keepRunning || !this.bikeConnected) return;
      const hr = this.hrClient;
      if (hr && !hr.connected && !hr.connecting && !hr.isScanning && Date.now() >= this.hrRetryAt) {
        await this.connectHeartRateSensor();
      }
    })();
    this.maintenanceOperation = operation;
    try { await operation; }
    finally { if (this.maintenanceOperation === operation) this.maintenanceOperation = null; }
  }

  /**
   * Re-detect Bluetooth adapters and adopt the resulting radio roles.
   *
   * Webcams, dongles and USB Bluetooth sticks commonly enumerate seconds after
   * boot. The roles resolved at startup would then stay pinned to a radio set
   * that no longer matches the hardware, so the appliance would advertise on
   * the onboard UART forever instead of using the dongle. Probing is rate
   * limited because detection shells out to hciconfig.
   *
   * @param {object} [options]
   * @param {string} [options.reason] - short reason for the log line.
   * @param {boolean} [options.force] - probe even inside the rate-limit window.
   * @returns {Promise<boolean>} true when the roles changed.
   */
  async refreshRadioRoles({reason = 'unspecified', force = false} = {}) {
    const now = Date.now();
    // detection runs synchronous hciconfig probes; probe less often while
    // a ride is live so a Pi Zero event loop is not stalled every 15 seconds.
    const idleForMs = now - this.lastBikeDisconnectedAt;
    const idleIntervalMs = idleForMs >= ADAPTER_PROBE_IDLE_FAST_WINDOW_MS
      ? ADAPTER_PROBE_IDLE_INTERVAL_MS
      : ADAPTER_PROBE_MIN_INTERVAL_MS;
    const probeIntervalMs = this.bikeConnected ? ADAPTER_PROBE_RIDE_INTERVAL_MS : idleIntervalMs;
    if (!force && now - this.lastAdapterProbeAt < probeIntervalMs) return false;
    this.lastAdapterProbeAt = now;

    let detected = [];
    let detection = null;
    try {
      // Injectable so tests can model hotplug without touching /sys.
      const detect = typeof this.opts.detectAdapters === 'function' ? this.opts.detectAdapters : detectAdapters;
      detection = detect();
      detected = (detection?.adapters || []).map(adapter => normalizeAdapterName(adapter) || adapter).filter(Boolean);
    } catch (_error) {
      return false; // A failed probe must never blank working roles.
    }
    if (!detected.length) return false;

    // The configured bike radio can disappear too (unplugged dongle). Only
    // switch it while nothing is riding, then rebind noble before the next scan.
    const currentBike = normalizeAdapterName(this.opts.bikeAdapter) || this.opts.bikeAdapter;
    let bikeAdapterChanged = false;
    if (!this.bikeConnected && !this.bike && !this.bikeConnectInProgress && currentBike && !detected.includes(currentBike)) {
      const hinted = normalizeAdapterName(detection?.bikeAdapter) || detection?.bikeAdapter;
      const replacement = hinted && detected.includes(hinted)
        ? hinted
        : detected.find(adapter => adapter !== currentBike);
      if (replacement) {
        this.setBikeAdapter(replacement, `${reason}-hotplug`);
        bikeAdapterChanged = true;
        this.pendingNobleReinit = true;
      }
    }

    const resolveOptions = {
      ...this.opts,
      // A derived list must be recomputed; a user-supplied list or pinned
      // primary adapter is sticky across hotplug refreshes.
      serverAdapters: this.serverAdaptersExplicit ? this.opts.serverAdapters : undefined,
      detectedAdapters: detected,
    };
    if (!this.serverAdaptersExplicit && !this.opts.serverAdapterExplicit) {
      const currentServer = normalizeAdapterName(this.opts.serverAdapter) || this.opts.serverAdapter;
      if (currentServer && !detected.includes(currentServer)) {
        // A derived advertising adapter vanished (USB dongle unplugged): move
        // advertising to a radio that is actually present.
        const normalizedBike = normalizeAdapterName(this.opts.bikeAdapter) || this.opts.bikeAdapter;
        const replacement = detected.find(adapter => adapter !== normalizedBike) ||
          detected.find(adapter => adapter === normalizedBike) ||
          detected[0];
        if (replacement) resolveOptions.serverAdapter = replacement;
      }
    }
    const desired = resolveServerAdapters(resolveOptions, this.multiRoleInfo);
    const current = (this.serverAdapters || []).map(String);
    const next = desired.map(String);
    const rolesChanged = !(current.length === next.length && current.every((adapter, index) => adapter === next[index]));
    if (!rolesChanged && !bikeAdapterChanged) {
      return false;
    }
    if (rolesChanged) {
      this.logger.log(
        `[gym-app] Bluetooth adapters changed (${detected.join(', ')}); ` +
        `BLE output ${current.join(', ') || 'none'} → ${next.join(', ') || 'none'} [${reason}]`
      );
      this.serverAdapters = next;
      this.opts.serverAdapters = next;
      if (next.length) this.opts.serverAdapter = next[0];
      this.configureMultiRole();
    }

    if (!this.serverStarted) {
      // Nothing is advertising yet: drop the old bindings so the next start
      // opens the newly chosen adapters.
      await this.resetBleServers();
    } else if (rolesChanged) {
      // Rebuild once a connected central disconnects (or the live adapter
      // disappears); otherwise the next advertising start consumes the queue.
      this.pendingServerRebuild = true;
      this.logger.log('[gym-app] new adapter roles queued for BLE output rebuild');
    }
    return true;
  }

  /**
   * Release the current BLE server and its bleno bindings without touching the
   * bike connection, so entries can be rebuilt for a new adapter set.
   * @returns {Promise<void>}
   * @private
   */
  async resetBleServers() {
    const server = this.server;
    this.server = null;
    this.serverStarted = false;
    if (!server) return;
    try {
      await server.stop();
    } catch (error) {
      this.logger.warn(`[gym-app] failed to stop BLE server before rebuilding: ${error.message}`);
    }
    for (const entry of server.entries || []) {
      try {
        if (typeof entry.server?.retire === 'function') entry.server.retire();
      } catch (_error) {
        // A binding that is already closed cannot be released twice.
      }
    }
  }

  async waitForRestartSignal() {
    // Teaching note: create a one-shot promise that resolves when an event
    // handler requests a reconnect (stats timeout, disconnect, etc).
    this.restartSignal = createDeferred();
    this.restartReason = null;
    if (this.pendingRestartReason) {
      // Teaching note: if a timeout fired before we started waiting, consume it now.
      const reason = this.pendingRestartReason;
      this.pendingRestartReason = null;
      this.restartSignal.resolved = true;
      this.restartSignal.resolve(reason);
    }
    const reason = await this.restartSignal.promise;
    this.logger.log(`[gym-app] reconnect requested (${reason})`);
  }

  requestRestart(reason) {
    if (!this.restartSignal || this.restartSignal.resolved) {
      // Teaching note: if we are not currently waiting, stash the reason so the
      // next wait cycle can pick it up.
      this.pendingRestartReason = reason;
      return;
    }
    this.restartReason = reason;
    this.restartSignal.resolved = true;
    this.restartSignal.resolve(reason);
  }

  clearRestartRequest() {
    // Teaching note: failed startup attempts can queue a restart before the main
    // loop reaches waitForRestartSignal(); once we enter the retry path that
    // stale request must be discarded so the next successful connect can settle.
    this.pendingRestartReason = null;
    this.restartReason = null;
    this.restartSignal = null;
  }

  async stopBikeConnection({ stopServer = false, discardBike = false } = {}) {
    // Teaching note: this cleans up the bike connection and optionally stops
    // advertising when we should not broadcast without a bike.
    const wasConnected = this.bikeConnected;
    this.bikeConnected = false;
    if (wasConnected) {
      this.lastBikeDisconnectedAt = Date.now();
    }
    this.bikeSession += 1;
    this.statsTimeout.cancel();
    this.bikeDisconnectTimeout.cancel();
    this.zeroBikeMetrics();
    this.healthMonitor?.metrics?.delete('bikeStats');
    this.clearRestartRequest();
    if (this.bike) {
      this.bike.off('disconnect', this.onBikeDisconnectBound);
      this.bike.off('stats', this.onBikeStatsBound);
      if (!discardBike && this.bike.disconnect) {
        await this.bike.disconnect().catch(() => {});
      }
      this.bike = null;
    }
    if (stopServer) {
      // Give an existing receiver time to survive an automatic bike reconnect.
      if (this.keepRunning) this.holdReceiverDuringReconnect();
      else this.stopAnt();
      // Teaching note: stop the HR bridge so we are not rebroadcasting HR
      // when there is no bike session in progress.
      if (this.hrClient) {
        await this.hrClient.disconnect().catch(() => {});
      }
      await this.stopOptionalSensorDiscovery('bike-connection-stop');
      await this.releaseScanOwnership('bike-connection-stop');
      if (!this.keepRunning) await this.stopServerAdvertising('bike-connection-stop');
    }
  }

  async ensureBluetoothPoweredOn() {
    // Teaching note: noble can get stuck in "unknown" state if the adapter id is
    // invalid or the HCI socket did not initialize, so we retry with timeouts.
    const maxAttempts = 3;
    const timeoutMs = 3000;  // Short timeout - if stateChange doesn't fire, adapter may not report state
    const retryDelayMs = 2000;
    const fallbackAdapters = this.getFallbackAdapters();
    let fallbackIndex = 0;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (!this.keepRunning) return;
      this.attachNobleDiagnostics(); // Teaching note: always log noble state changes and warnings.
      const state = this.noble?.state ?? 'unknown';
      if (state === 'poweredOn') {
        return;
      }
      let shouldReinitialize = false; // Track whether this attempt should force a noble reinit/fallback adapter hop.

      // Teaching note: If adapter is UP at OS level but noble reports unknown,
      // verify scan usability before proceeding; some stacks still fail scans.
      if (this.isAdapterUp(this.opts.bikeAdapter)) {
        this.logger.log(`[gym-app] adapter ${this.opts.bikeAdapter} is UP (verified via hciconfig); noble state is ${state}`);
        const canScan = await this.probeNobleScan(this.opts.bikeAdapter);
        if (!this.keepRunning) return;
        if (canScan) {
          this.logger.log('[gym-app] proceeding despite noble state mismatch (scan probe succeeded)');
          return;
        }
        this.logger.log(`[gym-app] adapter ${this.opts.bikeAdapter} is UP but scan probe failed; reinitializing noble instead of proceeding in degraded mode`);
        shouldReinitialize = true;
      }

      if (!shouldReinitialize) {
        this.logger.log(`[gym-app] waiting for Bluetooth adapter to become poweredOn (attempt ${attempt}/${maxAttempts}, current state: ${state})`);
        try {
          const nextState = await this.waitForNobleStateChange(timeoutMs);
          if (!this.keepRunning) return;
          if (nextState === 'poweredOn') {
            return;
          }
          this.logger.log(`[gym-app] Bluetooth adapter state is ${nextState}; reinitializing noble`);
          shouldReinitialize = true;
        } catch (error) {
          if (!this.keepRunning) return;
          this.logger.log(`[gym-app] Bluetooth adapter state timeout after ${timeoutMs}ms; checking if adapter is up...`);

          // If adapter is up, only continue if a probe scan succeeds.
          if (this.isAdapterUp(this.opts.bikeAdapter)) {
            const canScan = await this.probeNobleScan(this.opts.bikeAdapter);
            if (!this.keepRunning) return;
            if (canScan) {
              this.logger.log(`[gym-app] adapter ${this.opts.bikeAdapter} is UP (hciconfig confirms); proceeding despite noble state being ${state}`);
              return;
            }
            this.logger.log(`[gym-app] adapter ${this.opts.bikeAdapter} is UP but scan probe failed; forcing noble reinit`);
            shouldReinitialize = true;
          } else {
            this.logger.log(`[gym-app] adapter ${this.opts.bikeAdapter} is not responding; reinitializing noble`);
            shouldReinitialize = true;
          }
        }
      }

      if (!shouldReinitialize) {
        continue; // Defensive: if we somehow got here without a reason to reinit, start the next probe attempt.
      }

      const fallback = fallbackAdapters[fallbackIndex];
      if (fallback) {
        fallbackIndex += 1;
        // Teaching note: if the primary adapter does not power on, try another
        // detected adapter before giving up.
        this.logger.log(`[gym-app] adapter ${this.opts.bikeAdapter} failed; trying ${fallback}`);
        this.setBikeAdapter(fallback, 'fallback');
        await this.reinitializeNoble(`fallback-${attempt}`);
      } else {
        await this.reinitializeNoble(`attempt-${attempt}`);
      }
      if (!this.keepRunning) return;
      if (this.noble?.state === 'poweredOn') {
        return; // No need to sleep/retry when reinit already recovered the adapter.
      }
      await new Promise(resolve => {
        const finish = () => {
          clearTimeout(timer);
          this.startupCancellations.delete(finish);
          resolve();
        };
        const timer = setTimeout(finish, retryDelayMs);
        this.startupCancellations.add(finish);
        if (!this.keepRunning) finish();
      });
    }

    throw new Error('Bluetooth adapter never reached poweredOn');
  }

  isAdapterUp(adapterName) {
    // Teaching note: noble sometimes never updates state on some kernels, but
    // hciconfig still reports the true adapter status.
    const normalized = normalizeAdapterName(adapterName);
    if (!isHciAdapterName(normalized)) {
      return false; // Never pass an unvalidated adapter name to a system command.
    }
    try {
      const output = execFileSync('hciconfig', [normalized], { stdio: ['ignore', 'pipe', 'ignore'] })
        .toString();
      return /UP RUNNING/.test(output);
    } catch (_error) {
      return false;
    }
  }

  async probeNobleScan(adapterName) {
    // Teaching note: a short scan start/stop confirms noble is actually usable.
    if (!this.noble?.startScanningAsync || !this.noble?.stopScanningAsync) {
      return false;
    }
    const request = startScanningBounded(this.noble, [], false, {timeoutMs: 1500, adoptExisting: true});
    const cancel = () => request.cancel();
    this.startupCancellations.add(cancel);
    try {
      await request.promise;
      if (!this.keepRunning) return false;
      this.logger.log(`[gym-app] noble scan probe succeeded on ${adapterName}`);
      return true;
    } catch (error) {
      const message = String(error?.message || error || '');
      this.logger.log(`[gym-app] noble scan probe failed on ${adapterName}: ${message}`);
      return false;
    } finally {
      this.startupCancellations.delete(cancel);
      request.cancel();
    }
  }

  async waitForNobleStateChange(timeoutMs) {
    // Teaching note: wait specifically for a *usable* adapter state. Some
    // stacks emit transient "poweredOff" before settling into "poweredOn",
    // so we ignore intermediate states until we see a final answer or time out.
    if (!this.noble?.on) {
      throw new Error('noble instance unavailable');
    }
    const terminalStates = new Set(['poweredOn', 'unsupported', 'unauthorized']);
    const noble = this.noble;
    return new Promise((resolve, reject) => {
      const cancel = () => {
        cleanup();
        reject(new Error('Bluetooth startup cancelled'));
      };
      const onChange = (nextState) => {
        if (!terminalStates.has(nextState)) {
          return; // keep waiting; the adapter may still be powering up
        }
        cleanup();
        resolve(nextState);
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error('Bluetooth adapter state timeout'));
      }, timeoutMs);
      const cleanup = () => {
        clearTimeout(timer);
        noble.removeListener('stateChange', onChange);
        this.startupCancellations.delete(cancel);
      };
      this.startupCancellations.add(cancel);
      noble.on('stateChange', onChange);
      if (!this.keepRunning) cancel();
    });
  }

  async reinitializeNoble(reason) {
    // Teaching note: force a fresh noble instance so the HCI socket is reopened.
    this.logger.log(`[gym-app] reinitializing noble (${reason})`);
    const previousNoble = this.noble;
    // Accessory clients hold references to the old noble instance, so they must
    // be stopped before its socket is replaced or they scan a dead radio.
    await this.stopOptionalSensorDiscovery(`reinitialize-${reason}`);
    // Drop every scan claim on the old radio before its socket is replaced.
    await this.releaseScanOwnership(`reinitialize-${reason}`);
    if (!this.keepRunning) return;
    const { noble } = await this.initializeBluetooth(this.opts.bikeAdapter, { forceNewInstance: true });
    if (!this.keepRunning) {
      stopBluetoothStack(noble);
      return;
    }
    this.noble = noble;
    this.opts.noble = noble;
    // The reopened adapter needs a fresh refcounted scan owner.
    this.scanCoordinator = new ScanCoordinator(noble, {logger: this.logger});
    if (this.hrScanCoordinator && this.hrScanCoordinator.noble === previousNoble) {
      this.hrScanCoordinator = null;
    }
    this.attachNobleDiagnostics(); // Teaching note: reattach diagnostics to the new instance.
    // Teaching note: rebuild the connection manager so heart-rate scans use the new noble.
    this.connectionManager = new BluetoothConnectionManager(this.noble, {
      timeout: this.opts.connectionTimeout,
      maxRetries: this.opts.connectionRetries,
    });
    try {
      await this.rebuildHeartRateClient(previousNoble);
    } finally {
      // The abandoned native poll handle otherwise survives every fallback and
      // eventually prevents a clean process exit.
      if (previousNoble !== noble) {
        stopBluetoothStack(previousNoble);
      }
    }
  }

  heartRateExcludeLocalNames() {
    // Never let HR discovery connect back to Gymnasticon's own advertisement.
    return this.opts.serverName ? [this.opts.serverName] : undefined;
  }

  /**
   * Pick the noble instance for heart-rate discovery, replacing a binding that
   * was just stopped by a bike-noble reinit instead of handing it to the client.
   * @param {object|null} previousNoble - the noble instance being replaced.
   * @returns {Promise<object>} the noble instance the HR client should use.
   * @private
   */
  async resolveHeartRateNoble(previousNoble = null) {
    const wantsDedicatedAdapter = Boolean(this.heartRateAdapter && this.heartRateAdapter !== this.opts.bikeAdapter);
    if (!wantsDedicatedAdapter) {
      const stale = this.heartRateNoble;
      this.heartRateNoble = this.noble;
      if (stale && stale !== this.noble) {
        try { stopBluetoothStack(stale); } catch (_error) { /* already closed */ }
      }
      return this.noble;
    }
    const current = this.heartRateNoble;
    if (current && current !== this.noble && current !== previousNoble) {
      return current;
    }
    try {
      const {noble} = await this.initializeBluetooth(this.heartRateAdapter, {forceNewInstance: true});
      if (!this.keepRunning) {
        stopBluetoothStack(noble);
        this.heartRateNoble = this.noble;
        return this.noble;
      }
      this.heartRateNoble = noble;
      return noble;
    } catch (error) {
      this.logger.warn(
        `[gym-app] unable to open dedicated heart-rate adapter ${this.heartRateAdapter}; using bike adapter: ${error.message}`
      );
      this.heartRateNoble = this.noble;
      return this.noble;
    }
  }

  async rebuildHeartRateClient(previousNoble = null) {
    // Teaching note: only rebuild when HR is enabled and uses the bike adapter.
    if (!this.heartRateAutoPreference) {
      return;
    }
    if (this.hrClient) {
      await this.hrClient.disconnect().catch(() => {});
    }
    const nextNoble = await this.resolveHeartRateNoble(previousNoble);
    this.hrClient = new this.HeartRateClient(nextNoble, {
      deviceName: this.opts.heartRateDevice,
      serviceUuid: this.opts.heartRateServiceUuid,
      connectionManager: this.connectionManager,
      scanCoordinator: this.scanCoordinatorFor(nextNoble),
      excludeLocalNames: this.heartRateExcludeLocalNames(),
      scanTimeoutMs: this.sensorScanTimeoutMs(),
    });
    this.bindHeartRateClient(this.hrClient);
  }

  /**
   * Get the shared scan owner for a noble instance.
   * @param {object} noble - the noble instance that will scan.
   * @returns {ScanCoordinator} the coordinator for that instance.
   * @private
   */
  scanCoordinatorFor(noble) {
    if (!noble || noble === this.noble) {
      return this.scanCoordinator;
    }
    if (!this.hrScanCoordinator || this.hrScanCoordinator.noble !== noble) {
      this.hrScanCoordinator = new ScanCoordinator(noble, {logger: this.logger});
    }
    return this.hrScanCoordinator;
  }

  /**
   * Release every BLE scan holder so a bike scan can own the radio again.
   * @param {string} [reason] - short reason for logs.
   * @returns {Promise<void>}
   */
  async releaseScanOwnership(reason = 'unspecified') {
    const coordinators = new Set([this.scanCoordinator]);
    if (this.hrScanCoordinator) {
      coordinators.add(this.hrScanCoordinator);
    }
    for (const coordinator of coordinators) {
      if (!coordinator) {
        continue;
      }
      try {
        const stopped = await coordinator.releaseAll();
        if (stopped) {
          this.logger.log(`[gym-app] released shared BLE scan ownership (${reason})`);
        }
      } catch (error) {
        this.logger.error(`[gym-app] failed to release BLE scan ownership (${reason}): ${error.message}`);
      }
    }
  }

  /**
   * Stop the synthetic pedal emitter.
   *
   * Teaching note: the simulation timer reschedules itself, so shutdown and
   * every bike-loss path must cancel it explicitly. Otherwise a pedal stroke
   * fires after disconnect, pushes cadence back to the simulated value and
   * republishes telemetry for a bike that is already gone.
   * @private
   */
  stopPedalSimulation() {
    if (this.simulation) {
      this.simulation.stop();
    }
  }

  /**
   * True when the connected bike is the bot/simulation profile, which needs the
   * synthetic pedal emitter to advance the BLE crank counters.
   * @returns {boolean}
   * @private
   */
  isSimulationMode() {
    return this.opts.bike === 'bot';
  }

  handleRejection(reason) {
    // Async work is expected to handle its own failures; one that escapes is a
    // bug, but tearing the process down would drop the rider's watch and sensors.
    this.logger.error('[gym-app] unhandled rejection (service continues):', reason);
  }

  handleError(error) {
    if (this.fatalErrorHandled) {
      return;
    }
    this.fatalErrorHandled = true;
    this.logger.error('Fatal error:', error);
    void this.cleanup().finally(() => {
      process.exit(1);
    });
  }

  async start() {
    // Teaching note: initialize BLE advertising lazily after bike connect.
    // On some Pi/BlueZ combos, eager bleno init can interfere with noble scan
    // startup when only one adapter is available.
    await this.run();
  }

  async stop() {
    this.keepRunning = false;
    this.bikeConnected = false;
    this.bikeSession += 1;
    this.receiverGraceActive = false;
    this.receiverGrace.cancel();
    this.maintenanceInterval.cancel();
    this.bikeDisconnectTimeout.cancel();
    for (const cancel of this.startupCancellations) cancel();
    if (this.restartSignal && !this.restartSignal.resolved) {
      this.restartSignal.resolved = true;
      this.restartSignal.resolve('app-stop');
    }
    this.pingInterval.cancel();
    this.statsTimeout.cancel();
    this.stopPedalSimulation(); // No pedal stroke may fire after shutdown.

    let firstError;
    const stopSafely = async (label, action) => {
      try {
        await action();
      } catch (error) {
        if (!firstError) {
          firstError = error;
        }
        this.logger.error(`[gym-app] failed to stop ${label}:`, error);
      }
    };

    if (this.bike?.disconnect) {
      await stopSafely('bike connection', () => this.bike.disconnect());
    }
    // Teaching note: use the helper so the internal flag stays in sync.
    await stopSafely('BLE advertising', () => this.stopServerAdvertising('app-stop'));
    await stopSafely('ANT+ broadcaster', () => this.stopAnt());
    if (this.hrClient) {
      await stopSafely('heart-rate client', () => this.hrClient.disconnect());
    }
    await stopSafely('optional sensor discovery', () => this.stopOptionalSensorDiscovery('app-stop'));
    await stopSafely('shared BLE scan ownership', () => this.releaseScanOwnership('app-stop'));
    if (this.healthMonitor?.stop) {
      await stopSafely('health monitor', () => this.healthMonitor.stop());
    }
    this.releaseBluetoothResources();

    if (firstError) {
      throw firstError;
    }
  }

  releaseBluetoothResources() {
    const stacks = new Set([this.noble, this.heartRateNoble]);
    for (const {server} of this.server?.entries || []) {
      stacks.add(server?.bleno);
    }

    for (const stack of stacks) {
      try {
        stopBluetoothStack(stack);
      } catch (error) {
        // Continue releasing the remaining radios if one native binding is
        // already damaged or has been closed by the operating system.
        this.logger.error('[gym-app] failed to release Bluetooth HCI socket:', error);
      }
    }
  }

  async cleanup() {
    try {
      await this.stop();
    } catch (e) {
      this.logger.error(e);
    }
    if (typeof this.antStick?.removeListener === 'function') {
      this.antStick.removeListener('startup', this.onAntStickStartup);
      this.antStick.removeListener('shutdown', this.stopAnt);
    }
    if (typeof this.antStick?.close === 'function' && !this.antStickClosed) {
      try {
        this.antStick.close();
        this.antStickClosed = true;
      } catch (e) {
        this.logger.error('Error closing ANT+ stick', e);
      }
    }
    process.removeListener('unhandledRejection', this.rejectionHandler);
    process.removeListener('uncaughtException', this.errorHandler);
  }

  async run() {
    try {
      const state = this.noble?.state;
      this.logger.log(`[gym-app] checking Bluetooth adapter state: ${state ?? 'unknown'}`);
      this.attachNobleDiagnostics(); // Teaching note: log noble warnings/errors right away.
      await this.ensureBluetoothPoweredOn();
      if (!this.keepRunning) return;
      this.logger.log('[gym-app] Bluetooth adapter ready (poweredOn)');

      const retryDelayMs = Math.max(this.minimumRetryDelayMs, Number(this.opts.connectionRetryDelay ?? sharedDefaults.connectionRetryDelay ?? 5000)); // Guarantee a sensible retry floor in production while allowing tests to override it.
      const serverAdapterLabel = this.serverAdapters?.length ? this.serverAdapters.join(',') : this.opts.serverAdapter;
      this.logger.log(`[gym-app] startup opts: bike=${this.opts.bike} defaultBike=${this.opts.defaultBike} bikeAdapter=${this.opts.bikeAdapter} serverAdapter=${serverAdapterLabel}`);
      this.logger.log(`[gym-app] ANT+ mode: ${this.antEnabled ? 'enabled (USB ANT stick transport)' : 'disabled'}`); // ANT+ transport is independent from BLE adapter selection.
      this.logRadioMap(); // Emit one compact "which radio does what" line for Pi troubleshooting.
      // Background upkeep (adapter hotplug, advertising repair, sensor retry)
      // must run even if the first advertising start failed.
      this.maintenanceInterval.reset();

      while (this.keepRunning) { // Keep looping until shutdown or we successfully complete the full startup sequence.
        try {
          this.clearRestartRequest();
          const quietDiscovery = this.bikeWaitLogged;
          if (!quietDiscovery) {
            this.logger.log('connecting to bike...'); // Show progress on the console so headless installs still provide feedback.
          }
          // Free the radio from optional sensor scans before bike discovery.
          await this.releaseScanOwnership('bike-connect');
          if (!this.keepRunning) break;
          // A link noble lost track of keeps the bike connected and silent, so no scan would find it.
          await releaseUntrackedLinks([this.noble, this.heartRateNoble], normalizeAdapterName(this.opts.bikeAdapter) || 'hci0', {log: message => this.logger.log(message)});
          // Discovery needs its own budget: autodetect consumes the scan window
          // before returning a fallback, which still needs time to connect.
          this.bikeConnectInProgress = true;
          try {
            this.bike = await this.raceConnectWatchdog(
              this.createBikeClient(
                {...this.opts, scanCoordinator: this.scanCoordinator, quietDiscovery},
                this.noble
              ),
              {discovery: true}
            );
            this.updateHeartRateOutputForBike();
            // Teaching note: using bound handlers allows us to remove listeners when we reconnect.
            this.bike.on('disconnect', this.onBikeDisconnectBound); // Restart the app when the bike disconnects unexpectedly.
            this.bike.on('stats', this.onBikeStatsBound); // Stream bike telemetry into the BLE/ANT broadcasters.
            const baseConnectMs = this.bikeConnectTimeoutSeconds * 1000;
            const proposedBudgetMs = typeof this.bike.getConnectTimeoutMs === 'function'
              ? this.bike.getConnectTimeoutMs(baseConnectMs)
              : baseConnectMs;
            const connectBudgetMs = Number.isFinite(proposedBudgetMs) && proposedBudgetMs > 0
              ? Math.max(baseConnectMs, proposedBudgetMs)
              : baseConnectMs;
            // Always use an explicit finite bound: bikeConnectTimeout 0/invalid
            // values resolve to the safe default instead of disabling the watchdog.
            await this.raceConnectWatchdog(this.bike.connect(), {timeoutMs: connectBudgetMs});
          } finally {
            this.bikeConnectInProgress = false;
          }
          this.bikeConnected = true;
          this.bikeScanAttempts = 0;
          this.bikeWaitLogged = false;
          this.bikeWaitStartedAt = 0;
          this.lastBikeWaitLogAt = 0;
          this.receiverGraceActive = false;
          this.receiverGrace.cancel();
          this.logger.log(`bike connected ${this.bike.address}`); // Log the MAC so users can confirm which console paired.
          // Teaching note: only advertise once the bike is connected so we do
          // not broadcast phantom sensors while idle. A failed start must not
          // drop the ride; maintenance retries the advertising output.
          await this.startAdvertisingForRide('bike-connected');
          if (!this.keepRunning) break;
          if (this.antEnabled && !this.antServer?.isRunning) {
            this.startAnt(); // Fire up ANT+ broadcasting (no-op if the stick is missing).
          }

          this.pingInterval.reset();
          this.statsTimeout.reset();
          this.bikeDisconnectTimeout.reset();
          // Accessories must not delay receiver keep-alives or bike recovery.
          this.startOptionalSensors().catch(error => this.logger.warn(`Optional sensor startup failed: ${error.message}`));
          // Teaching note: stay in the loop and wait for a disconnect/timeout so
          // we can reconnect without killing the whole systemd service.
          await this.waitForRestartSignal();
          // Teaching note: once a restart is requested, tear down the bike
          // connection and stop advertising until we reconnect.
          await this.stopBikeConnection({ stopServer: true });
        } catch (e) {
          const waiting = this.isBikeWaitingError(e);
          if (waiting) {
            this.logBikeWaiting(e, retryDelayMs);
          } else {
            this.logger.error(e); // Surface unexpected failures so users can photograph the console for debugging.
          }
          this.clearRestartRequest(); // Retry errors already trigger a new connection attempt; discard stale pre-wait restart requests from the failed cycle.
          // Teaching note: stop advertising on errors so we only broadcast when
          // a bike is actually connected.
          const resetRadio = e.code === 'BLE_CONNECTION_CLEANUP_FAILED';
          await this.stopBikeConnection({ stopServer: true, discardBike: resetRadio }).catch(() => {});
          if (resetRadio && this.keepRunning) {
            await this.reinitializeNoble('unconfirmed-connection-cancellation');
          }
          if (!waiting) {
            this.logger.log(`retrying connection in ${retryDelayMs / 1000}s (adjust with --connection-retry-delay)`); // Give a friendly heads-up that retries are automatic.
          }
          if (!this.keepRunning) {
            break;
          }
          const longIdle = waiting &&
            this.bikeWaitStartedAt > 0 &&
            Date.now() - this.bikeWaitStartedAt >= BIKE_WAIT_LONG_IDLE_MS;
          const sleepDelayMs = longIdle
            ? Math.max(retryDelayMs, BIKE_WAIT_LONG_RETRY_DELAY_MS)
            : retryDelayMs;
          await this.sleep(sleepDelayMs); // Wait before the next attempt to avoid hammering the Bluetooth stack.
        }
      }
    } catch (e) {
      this.logger.error(e);
      await this.cleanup();
      throw e;
    }
  }

  /**
   * Await a startup step but stop waiting as soon as the connect watchdog fires.
   *
   * Teaching note: bike discovery (autodetect) performs BLE scans that can wedge
   * inside noble. Racing the watchdog means the run loop falls through to its
   * retry path instead of hanging on an await that never settles.
   * @param {Promise<*>} promise - the startup step to wait for.
   * @param {object} [options] - select the separate discovery deadline.
   * @returns {Promise<*>} the step result, or a rejection on timeout or shutdown.
   * @private
   */
  raceConnectWatchdog(promise, {discovery = false, timeoutMs} = {}) {
    return new Promise((resolve, reject) => {
      let settled = false;
      let timer;
      const onTimeout = () => {
        settled = true;
        cleanup();
        reject(new Error(`bike ${discovery ? 'discovery' : 'connect'} watchdog expired`));
      };
      const cancel = () => {
        settled = true;
        cleanup();
        reject(new Error('bike startup cancelled'));
      };
      const cleanup = () => {
        clearTimeout(timer);
        this.startupCancellations.delete(cancel);
      };
      this.startupCancellations.add(cancel);
      const baseMs = this.bikeConnectTimeoutSeconds * 1000;
      if (discovery) {
        timer = setTimeout(onTimeout, baseMs + DISCOVERY_WATCHDOG_MARGIN_MS);
      } else if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
        timer = setTimeout(onTimeout, timeoutMs);
      } else {
        timer = setTimeout(onTimeout, baseMs);
      }
      Promise.resolve(promise).then(
        (value) => {
          if (settled) {
            if (discovery && value?.disconnect) {
              Promise.resolve().then(() => value.disconnect()).catch(() => {});
            }
            return;
          }
          settled = true;
          cleanup();
          resolve(value);
        },
        (error) => {
          cleanup();
          reject(error);
        }
      );
      if (!this.keepRunning) cancel();
    });
  }

  /**
   * Start optional sensors after the required bike/server path is already live.
   *
   * Speed and cadence accessory scans are serialized to avoid overlapping noble
   * activity on low-end Raspberry Pi hardware. Bike-derived cadence and speed
   * output does not depend on these optional clients.
   */
  async startOptionalSensors() {
    const session = this.bikeSession;
    const cancelled = () => !this.keepRunning || session !== this.bikeSession;
    const enabledCount = [
      this.hrClient ? 1 : 0,
      this.speedSensorEnabled ? 1 : 0,
      this.cadenceSensorEnabled ? 1 : 0,
    ].reduce((a, b) => a + b, 0);

    if (enabledCount === 0) {
      return;
    }

    if (this.sensorDiscoveryDelayMs > 0) {
      this.logger.log(`[sensors] waiting ${this.sensorDiscoveryDelayMs}ms before optional sensor discovery`);
      await this.sleep(this.sensorDiscoveryDelayMs);
    }
    if (cancelled()) return;

    this.logger.log(`[sensors] starting ${enabledCount} optional sensor(s) conservatively...`);

    if (this.hrClient) {
      await this.connectHeartRateSensor().catch((err) => {
        this.logger.warn(`Heart-rate sensor startup failed: ${err.message}`);
      });
    }
    if (cancelled()) return;

    if (this.speedSensorEnabled) {
      await this.connectSpeedSensor().catch((err) => {
        this.logger.warn(`Speed sensor startup failed: ${err.message}`);
      });
    }
    if (cancelled()) return;

    if (this.cadenceSensorEnabled) {
      await this.connectCadenceSensor().catch((err) => {
        this.logger.warn(`Cadence sensor startup failed: ${err.message}`);
      });
    }

    const connectedCount = [
      this.hrClient?.connected ? 1 : 0,
      this.speedSensorConnected ? 1 : 0,
      this.cadenceSensorConnected ? 1 : 0,
    ].reduce((a, b) => a + b, 0);

    this.logger.log(`[sensors] optional sensor startup complete: ${connectedCount} connected`);
  }

  /**
   * Connect to heart rate sensor (optional).
   * Failures don't block app startup (app continues without HR).
   */
  async connectHeartRateSensor() {
    if (!this.hrClient || this.hrStartOperation) return this.hrStartOperation;
    const client = this.hrClient;
    const operation = (async () => {
      try {
        await client.connect();
        this.hrRetryAt = 0;
        this.hrRetryDelayMs = 5000;
        this.logger.log('[HeartRate] sensor discovery started');
      } catch (err) {
        this.logger.warn(`[HeartRate] discovery failed; retrying automatically: ${err.message}`);
        await client.disconnect().catch(() => {});
        this.hrRetryAt = Date.now() + this.hrRetryDelayMs;
        this.hrRetryDelayMs = Math.min(60000, this.hrRetryDelayMs * 2);
      }
    })();
    this.hrStartOperation = operation;
    try { await operation; }
    finally { if (this.hrStartOperation === operation) this.hrStartOperation = null; }
  }

  /**
   * Connect to speed sensor (optional).
   * Failures don't block app startup (app continues without speed sensor).
   */
  async connectSpeedSensor() {
    if (!this.speedSensorEnabled || this.speedSensor) return;  // Already attempted

    try {
      this.speedSensor = new this.SpeedSensorClient(this.noble, {
        logger: this.logger,
        connectionManager: this.connectionManager,
        scanCoordinator: this.scanCoordinator,
        excludeLocalNames: this.heartRateExcludeLocalNames(),
        deviceName: this.opts.speedSensorName,
        wheelCircumferenceM: this.speedOptions.circumferenceM,
        connectTimeout: this.opts.sensorConnectTimeout ?? sharedDefaults.sensorConnectTimeout,
        statTimeout: this.opts.sensorStatTimeout || 5000,
        retryDelay: this.opts.sensorRetryDelay ?? DEFAULT_SENSOR_RETRY_DELAY_MS,
        maxRetryDelay: this.opts.sensorMaxRetryDelay ?? DEFAULT_SENSOR_MAX_RETRY_DELAY_MS,
        maxConnectRetries: this.opts.sensorMaxConnectRetries,
      });

      this.speedSensor.on('stats', this.onSpeedSensorStatsBound);
      this.speedSensor.on('connected', () => {
        this.speedSensorConnected = true;
        this.logger.log('[SpeedSensor] connected');
      });
      this.speedSensor.on('disconnect-detected', () => {
        this.speedSensorConnected = false;
        this.logger.warn('[SpeedSensor] disconnected, attempting reconnect...');
      });
      this.speedSensor.on('connection-failed', () => {
        this.logger.error('[SpeedSensor] max reconnect attempts exceeded');
        this.speedSensor = null;
      });

      await this.speedSensor.connect();
    } catch (err) {
      this.logger.error(`[SpeedSensor] startup failed: ${err.message}`);
      if (this.speedSensor) {
        await this.speedSensor.disconnect().catch(() => {});
        this.speedSensor = null;
      }
    }
  }

  /**
   * Connect to cadence sensor (optional).
   * Failures don't block app startup (app continues without cadence sensor).
   */
  async connectCadenceSensor() {
    if (!this.cadenceSensorEnabled || this.cadenceSensor) return;  // Already attempted

    try {
      this.cadenceSensor = new this.CadenceSensorClient(this.noble, {
        logger: this.logger,
        connectionManager: this.connectionManager,
        scanCoordinator: this.scanCoordinator,
        excludeLocalNames: this.heartRateExcludeLocalNames(),
        deviceName: this.opts.cadenceSensorName,
        connectTimeout: this.opts.sensorConnectTimeout ?? sharedDefaults.sensorConnectTimeout,
        statTimeout: this.opts.sensorStatTimeout || 5000,
        retryDelay: this.opts.sensorRetryDelay ?? DEFAULT_SENSOR_RETRY_DELAY_MS,
        maxRetryDelay: this.opts.sensorMaxRetryDelay ?? DEFAULT_SENSOR_MAX_RETRY_DELAY_MS,
        maxConnectRetries: this.opts.sensorMaxConnectRetries,
      });

      this.cadenceSensor.on('stats', this.onCadenceSensorStatsBound);
      this.cadenceSensor.on('connected', () => {
        this.cadenceSensorConnected = true;
        this.logger.log('[CadenceSensor] connected');
      });
      this.cadenceSensor.on('disconnect-detected', () => {
        this.cadenceSensorConnected = false;
        this.logger.warn('[CadenceSensor] disconnected, attempting reconnect...');
      });
      this.cadenceSensor.on('connection-failed', () => {
        this.logger.error('[CadenceSensor] max reconnect attempts exceeded');
        this.cadenceSensor = null;
      });

      await this.cadenceSensor.connect();
    } catch (err) {
      this.logger.error(`[CadenceSensor] startup failed: ${err.message}`);
      if (this.cadenceSensor) {
        await this.cadenceSensor.disconnect().catch(() => {});
        this.cadenceSensor = null;
      }
    }
  }

  async stopOptionalSensorDiscovery(reason = 'unspecified') {
    const stops = [];
    if (this.speedSensor) {
      const sensor = this.speedSensor;
      this.speedSensor = null;
      this.speedSensorConnected = false;
      stops.push(
        sensor.disconnect()
          .catch((err) => this.logger.warn(`[SpeedSensor] failed to stop during ${reason}: ${err.message}`))
          .finally(() => {
            if (typeof sensor.removeAllListeners === 'function') {
              sensor.removeAllListeners();
            }
          })
      );
    }
    if (this.cadenceSensor) {
      const sensor = this.cadenceSensor;
      this.cadenceSensor = null;
      this.cadenceSensorConnected = false;
      stops.push(
        sensor.disconnect()
          .catch((err) => this.logger.warn(`[CadenceSensor] failed to stop during ${reason}: ${err.message}`))
          .finally(() => {
            if (typeof sensor.removeAllListeners === 'function') {
              sensor.removeAllListeners();
            }
          })
      );
    }
    if (stops.length) {
      this.logger.log(`[sensors] stopping optional speed/cadence discovery (${reason})`);
      await Promise.all(stops);
    }
  }

  /**
   * Update cumulative crank and wheel state for BLE notifications.
   * @param {number} cadence - pedaling cadence in rpm.
   * @param {number} speed - ground speed in meters per second.
   * @param {number} [timestampSeconds] - sample time in SECONDS (not milliseconds).
   */
  integrateKinematics(cadence, speed, timestampSeconds) { // Seconds, matching monotonicSeconds() - never milliseconds.
    const now = Number.isFinite(timestampSeconds) ? timestampSeconds : this.monotonicNow(); // Use provided timestamp or fall back to the monotonic clock.
    const last = this.kinematics.lastTimestamp ?? now; // When this is the first sample treat dt as zero.
    // Teaching note: clamp dt defensively. A millisecond value leaking into the
    // seconds contract (or a long suspend/clock jump) used to turn 30 ms into
    // 30 s and inflate the revolution counters by thousands of turns.
    let dt = now - last;
    if (!Number.isFinite(dt) || dt < 0) {
      dt = 0; // Ensure we never integrate backwards when timestamps jitter.
    } else if (dt > MAX_INTEGRATION_SECONDS) {
      dt = MAX_INTEGRATION_SECONDS; // Absurd gaps are clamped to a plausible telemetry window.
    }
    this.kinematics.lastTimestamp = now; // Persist the sample time for the next update.
    // Teaching note: event times come from an internal timeline that only
    // advances by the clamped gap, never from the raw input clock. Even if a
    // caller's clock steps backwards, event times keep moving forward with the
    // revolution counts instead of freezing (which let a receiver decode
    // thousands of km/h once the clock caught up).
    this.kinematics.timeline += dt;
    const timeline = this.kinematics.timeline;

    const safeCadence = Number.isFinite(cadence) ? Math.max(0, cadence) : 0; // Drop NaN/negative cadences before integrating.
    const crankRevsPerSecond = safeCadence / 60; // Crank rotation rate implied by this sample's cadence.
    const crankIncrement = crankRevsPerSecond * dt; // Convert RPM to revolutions per second and multiply by elapsed time.
    this.kinematics.crankRevolutions += crankIncrement; // Accumulate crank revolutions in floating-point space for precision.
    this.kinematics.crankRevolutions %= 0x10000; // Keep the accumulator within the 16-bit wrap window to avoid floating-point blow up.

    const circumference = this.speedOptions.circumferenceM || defaults.speedFallback.circumferenceM; // Pull the wheel circumference to map speed to revolutions.
    const safeSpeed = Number.isFinite(speed) ? Math.max(0, speed) : 0; // Guard against bogus speed readings.
    const wheelRevsPerSecond = circumference > 0 ? safeSpeed / circumference : 0; // Wheel rotation rate implied by this sample's speed.
    const wheelIncrement = wheelRevsPerSecond * dt; // Convert linear speed back to wheel revolutions.
    this.kinematics.wheelRevolutions += wheelIncrement; // Accumulate wheel revolutions for the CSC service.
    this.kinematics.wheelRevolutions %= 0x100000000; // Apply 32-bit wrap so the counter mirrors BLE behavior.

    const nextCrankRevolutions = Math.floor(this.kinematics.crankRevolutions) & 0xffff; // Snapshot the 16-bit cumulative crank count for this sample.
    const nextWheelRevolutions = Math.floor(this.kinematics.wheelRevolutions) >>> 0; // Snapshot the 32-bit cumulative wheel count for this sample.

    // Teaching note: per the CSC spec, "last event time" is the time of the
    // most recent revolution event, not the timestamp of the packet itself.
    // Receivers compute speed/cadence as revolutions / (time between event
    // stamps). Stamping the sample arrival time made that ratio swing with
    // whole-revolution rounding and BLE delivery jitter (a steady 30 km/h read
    // as 23/30/38 km/h, a steady 90 rpm as 60/120 rpm with ~1 s samples).
    // Instead, back-date each stamp to when the accumulator crossed its last
    // whole revolution at this sample's rate, so any two stamps reproduce the
    // bike's speed and cadence.
    if (nextCrankRevolutions !== this.crank.revolutions) {
      this.kinematics.lastCrankEventTimestamp = lastRevolutionTime(
        timeline, dt, this.kinematics.crankRevolutions, crankRevsPerSecond, this.kinematics.lastCrankEventTimestamp);
    }
    if (nextWheelRevolutions !== this.wheel.revolutions) {
      this.kinematics.lastWheelEventTimestamp = lastRevolutionTime(
        timeline, dt, this.kinematics.wheelRevolutions, wheelRevsPerSecond, this.kinematics.lastWheelEventTimestamp);
    }

    this.crank = { // Build the BLE-friendly crank snapshot (16-bit revolutions + last event timestamp in seconds).
      timestamp: this.kinematics.lastCrankEventTimestamp,
      revolutions: nextCrankRevolutions,
    };

    this.wheel = { // Build the BLE-friendly wheel snapshot (32-bit revolutions + last event timestamp in seconds).
      timestamp: this.kinematics.lastWheelEventTimestamp,
      revolutions: nextWheelRevolutions,
    };
  }

  publishTelemetry() { // Push the latest power/cadence/speed state to BLE and ANT+ consumers.
    if (this.server) {
      this.server.ensureCscCapabilities({ supportWheel: true, supportCrank: true }); // Always advertise both wheel and crank data so speed shows up in apps.
      this.server.updatePower({ power: this.power, cadence: this.currentCadence, crank: this.crank }); // Send Cycling Power measurements including crank events.
      this.server.updateCsc({ wheel: this.wheel, crank: this.crank }); // Send CSC measurements with cumulative wheel/crank counters.
    }
    if (this.antServer?.isRunning) { // Forward to ANT+ profiles when broadcasting is active.
      const circumference = this.speedOptions.circumferenceM || defaults.speedFallback.circumferenceM;
      const distanceMeters = this.kinematics.wheelRevolutions * (Number.isFinite(circumference) ? circumference : 0);
      this.antServer.updateMeasurement({
        power: this.power,
        cadence: this.currentCadence,
        crank: this.crank,
        wheel: this.wheel,
        speed: this.currentSpeed || 0,
        distanceMeters,
        elapsedSeconds: this.kinematics.timeline,
      });
    }
  }

  onPedalStroke(timestampMs) {
    if (!this.keepRunning) {
      return; // A stroke queued before shutdown must not publish telemetry.
    }
    this.pingInterval.reset();
    const cadence = this.simulation.cadence ?? this.currentCadence; // Use simulated cadence when bot mode drives the app.
    const speed = estimateSpeedMps(cadence, this.speedOptions); // Estimate speed for simulation strokes so CSC stays alive.
    this.currentCadence = cadence; // Track cadence for ANT+/BLE ping intervals.
    this.currentSpeed = speed; // Track speed for FE-C telemetry.
    // Teaching note: the simulation reports pedal times in MILLISECONDS while
    // integrateKinematics works in SECONDS. Convert at this boundary; passing
    // 30 (ms) straight through integrated 30 seconds of pedaling.
    const timestampSeconds = Number.isFinite(timestampMs) ? timestampMs / 1000 : this.monotonicNow();
    this.integrateKinematics(cadence, speed, timestampSeconds); // Update cumulative crank/wheel counters based on the simulated stroke.
    this.logger.log(`pedal stroke [timestamp=${timestampSeconds}s revolutions=${this.crank.revolutions} power=${this.power}W]`);
    this.publishTelemetry(); // Push the updated measurement to BLE/ANT clients.
  }

  onPingInterval() {
    debuglog(`pinging app since no stats or pedal strokes for ${this.pingInterval.interval}s`);
    this.publishTelemetry(); // Re-send the last known measurement so connected apps stay alive.
  }

  onHeartRate(hr) {
    if (!Number.isFinite(hr) || hr <= 0) {
      this.externalHeartRate = null;
      this.publishHeartRate();
      return;
    }
    this.externalHeartRate = { value: hr, at: this.monotonicNow() };
    this.publishHeartRate();
  }

  resolveHeartRate() {
    const now = this.monotonicNow();
    const fresh = (entry) =>
      entry && (now - entry.at) <= HEART_RATE_STALE_SECONDS ? entry.value : null;
    const external = fresh(this.externalHeartRate);
    const bike = fresh(this.bikeHeartRate);
    if (this.heartRateSource === 'bike') {
      return bike ?? 0;
    }
    if (this.heartRateSource === 'sensor') {
      return external ?? 0;
    }
    return external ?? bike ?? 0;
  }

  publishHeartRate() {
    const hr = this.resolveHeartRate();
    let antHr = 0;
    if (this.antHrmMode === 'eager') {
      antHr = hr;
    } else if (this.antHrmMode === 'lazy') {
      if (!this.antHrmLatchOpen && Number.isFinite(hr) && hr > 0) {
        this.antHrmLatchOpen = true;
        if (typeof this.antServer?.setHrmEnabled === 'function') {
          this.antServer.setHrmEnabled(true);
        }
      }
      // Once opened, keep sending HR (including 0 through gaps) until ANT+ stops.
      antHr = this.antHrmLatchOpen ? hr : 0;
    }
    const bleHr = this.heartRateBleOutputEnabled ? hr : 0;
    if (this.server?.updateHeartRate) {
      this.server.updateHeartRate(bleHr);
    }
    if (this.antServer?.updateHeartRate) {
      this.antServer.updateHeartRate(antHr);
    }
  }

  /**
   * Handle wheel speed data from an optional BLE CSC sensor.
   * Format: { wheelRevolutions, revolutionsSinceLastEvent, timeSinceLastEvent, speedMps?, timestamp }
   */
  onSpeedSensorStats(stats) {
    if (!stats) return;
    const speed = Number.isFinite(stats.speedMps) ? Math.max(0, stats.speedMps) : null;
    if (speed !== null) {
      this.externalSpeed = {value: speed, at: this.monotonicNow()};
    }
    debuglog(`[SpeedSensor] stats: wheelRevolutions=${stats.wheelRevolutions} revsSinceLastEvent=${stats.revolutionsSinceLastEvent} timeSinceLastEvent=${Number(stats.timeSinceLastEvent || 0).toFixed(3)}s speed=${speed ?? 'n/a'}m/s`);
  }

  /**
   * Handle crank cadence data from an optional BLE CSC sensor.
   * Format: { crankRevolutions, revolutionsSinceLastEvent, timeSinceLastEvent, cadenceRpm, timestamp }
   */
  onCadenceSensorStats(stats) {
    if (!stats) return;
    const cadence = Number.isFinite(stats.cadenceRpm) ? Math.max(0, stats.cadenceRpm) : null;
    if (cadence !== null) {
      this.externalCadence = {value: cadence, at: this.monotonicNow()};
    }
    debuglog(`[CadenceSensor] stats: crankRevolutions=${stats.crankRevolutions} cadenceRpm=${cadence ?? 'n/a'} timeSinceLastEvent=${Number(stats.timeSinceLastEvent || 0).toFixed(3)}s`);
  }

  onHealthMetricStale(metricName) {
    if (metricName === 'bikeStats') {
      // Diagnostics must not impose a second, conflicting disconnect deadline.
      debuglog('health monitor detected stale bike telemetry');
    }
  }

  onBikeStats(stats) {
    if (!this.keepRunning) return;
    const { power, cadence, speed, heartRate } = stats || {};
    const now = this.monotonicNow();
    const scaledPower = power > 0 ? Math.max(0, Math.round(power * this.powerScale + this.powerOffset)) : 0; // Apply calibration and clamp to non-negative watts.
    const bikeCadence = Number.isFinite(cadence) ? Math.max(0, cadence) : null;
    const externalCadence = this.externalCadence &&
      (now - this.externalCadence.at) <= EXTERNAL_SENSOR_STALE_SECONDS ? this.externalCadence.value : null;
    const safeCadence = bikeCadence !== null && bikeCadence > 0
      ? bikeCadence
      : (externalCadence ?? bikeCadence ?? 0); // Use the optional CSC sensor when the bike omits cadence.
    const nativeSpeed = Number.isFinite(speed) ? Math.max(0, speed) : null; // Use bike-provided speed when available.
    const externalSpeed = this.externalSpeed &&
      (now - this.externalSpeed.at) <= EXTERNAL_SENSOR_STALE_SECONDS ? this.externalSpeed.value : null;
    const inferredSpeed = nativeSpeed ?? externalSpeed ?? estimateSpeedMps(safeCadence, this.speedOptions); // Bike speed, then CSC wheel speed, then cadence estimate.

    const processed = this.metricsProcessor.process({
      power: scaledPower,
      cadence: safeCadence,
      speed: inferredSpeed,
    });

    const statsLine = `received stats from bike [power=${processed.power}W cadence=${processed.cadence}rpm speed=${(processed.speed ?? inferredSpeed).toFixed(2)}m/s]`;
    if (this.lastStatsLogAt === null || now - this.lastStatsLogAt >= STATS_LOG_INTERVAL_SECONDS) {
      this.logger.log(statsLine);
      this.lastStatsLogAt = now;
    } else {
      debuglog(statsLine);
    }
    this.statsTimeout.reset(); // Clear the bike stats timeout since we just received fresh data.
    this.bikeDisconnectTimeout.reset();
    if (this.pingInterval._timeout) {
      // Real stats are the keep-alive; only idle gaps should emit ping frames.
      this.pingInterval.reset();
    }
    this.power = processed.power; // Store the smoothed power for ping intervals and ANT+ updates.
    this.currentCadence = processed.cadence; // Track cadence for ANT+ and BLE keep-alives.
    if (this.isSimulationMode()) {
      // Bot mode has no real crank sensor: the synthetic emitter produces the
      // pedal strokes (and therefore the crank revolutions) for CSC output.
      if (this.simulation.stopped) {
        this.simulation.start();
      }
      this.simulation.cadence = processed.cadence;
    } else {
      // Teaching note: real bike stats only mirror cadence. Assigning through
      // the scheduling setter here armed the pedal timer during normal riding,
      // so a stroke could fire after disconnect/shutdown.
      this.simulation.mirrorCadence(processed.cadence);
    }
    if (this.healthMonitor) {
      this.healthMonitor.recordMetric('bikeStats', processed);
    }

    if (typeof heartRate === 'number') {
      this.bikeHeartRate = heartRate > 0 ? { value: heartRate, at: this.monotonicNow() } : null;
    } else if (!('heartRate' in (stats || {}))) {
      // A console frame without a heart-rate field means the console no longer
      // has fresh HR (for example FTMS expiry); drop the previous value now
      // instead of waiting for the generic 10 s app staleness window.
      this.bikeHeartRate = null;
    }
    this.publishHeartRate();

    const speedForKinematics = Number.isFinite(processed.speed) ? processed.speed : inferredSpeed;
    this.currentSpeed = speedForKinematics;
    this.integrateKinematics(processed.cadence, speedForKinematics, this.monotonicNow()); // Update cumulative wheel/crank counters for CSC.
    this.publishTelemetry(); // Broadcast the updated metrics to BLE and ANT+ clients.
  }

  onBikeStatsTimeout() {
    if (!this.keepRunning) return;
    this.logger.log(`bike telemetry stale after ${this.statsTimeout.interval}s; reporting zero while waiting`);
    this.zeroBikeMetrics();
  }

  onBikeDisconnect({ address }) {
    this.logger.log(`bike disconnected ${address}`);
    this.onBikeUnavailable('bike-disconnect');
  }

  onBikeUnavailable(reason) {
    if (!this.keepRunning) return;
    if (this.bikeConnected) {
      this.lastBikeDisconnectedAt = Date.now();
    }
    this.bikeConnected = false;
    this.bikeSession += 1;
    this.statsTimeout.cancel();
    this.bikeDisconnectTimeout.cancel();
    this.zeroBikeMetrics();
    this.holdReceiverDuringReconnect();
    if (this.hrClient) this.hrClient.disconnect().catch(() => {});
    this.stopOptionalSensorDiscovery(reason).catch(() => {});
    this.requestRestart(reason);
  }

  startAnt() {
    if (!this.antEnabled || !this.antStick || !this.antServer) { // Skip when ANT+ broadcasting is disabled or hardware unavailable.
      this.antStartQueued = false;
      return;
    }
    if (this.antStickReleasePromise) {
      this.antStartQueued = true;
      const pending = this.antStickReleasePromise;
      pending.finally(() => {
        if (this.antStickReleasePromise === pending) {
          this.antStickReleasePromise = null;
        }
        const shouldStart = this.antStartQueued;
        this.antStartQueued = false;
        if (shouldStart && this.keepRunning && this.antEnabled) {
          this.startAnt();
        }
      });
      return;
    }
    if (!this.antServer.isRunning && this.antStick.opened === true) {
      this.logger.warn('[gym-app] ANT+ stick is already open but not running; closing it before retry');
      this.stopAnt();
      return;
    }
    this.antStartQueued = false;
    try {
      if (!this.antStick.is_present()) { // If the stick is not detected, log and fall back to BLE-only mode.
        this.clearAntStartPending();
        this.logger.log('no ANT+ stick found');
        return;
      }
    } catch (err) {
      this.clearAntStartPending();
      this.noteAntFailure(() => this.logger.error('failed to probe ANT+ stick; continuing without ANT+', err));
      return;
    }
    try {
      this.setAntStartPending();
      const opened = this.antStick.open();
      if (opened === false) {
        this.clearAntStartPending();
        this.noteAntFailure(() => this.logger.error('failed to open ANT+ stick'));
        return;
      }
      this.antStickClosed = false;
      if (this.antFailureCount === 0) {
        this.logger.log('[gym-app] ANT+ stick detected; BLE adapter selection does not affect ANT+ USB transport');
      }
      const hasEventEmitter = typeof this.antStick.on === 'function';
      // Teaching note: gd-ant-plus fires the 'startup' event only after its
      // init handshake (reset -> capabilities -> network key) completes. If
      // the stick exposes that async signal we must wait for it; configuring
      // the channel before then gets dropped by the stick, so ANT+ would
      // silently never broadcast. The direct call is only for sticks that
      // have no event emitter at all.
      if (!hasEventEmitter) {
        this.onAntStickStartup();
      }
    } catch (err) {
      this.clearAntStartPending();
      this.noteAntFailure(() => this.logger.error('failed to open ANT+ stick', err));
    }
  }

  getAntStatusForLogs() { // Best-effort ANT status probe used for startup diagnostics.
    if (!this.antEnabled) {
      return 'disabled';
    }
    if (!this.antStick) {
      return 'enabled-no-stick';
    }
    try {
      return this.antStick.is_present() ? 'enabled-stick-present' : 'enabled-stick-missing';
    } catch (_error) {
      return 'enabled-probe-error';
    }
  }

  logRadioMap() { // Single-line adapter assignment summary to simplify support requests.
    const bike = this.opts.bikeAdapter || 'unknown';
    const advertise = this.serverAdapters?.length ? this.serverAdapters.join(',') : (this.opts.serverAdapter || 'unknown');
    const hr = this.hrClient ? (this.heartRateAdapter || bike) : 'disabled';
    const ant = this.getAntStatusForLogs();
    this.logger.log(`[gym-app] radio map: bike-scan=${bike} ble-advertise=${advertise} hr-scan=${hr} ant=${ant}`);
  }

  onAntStickStartup() {
    if (!this.antEnabled || !this.antServer || this.antServer.isRunning) { // Ignore duplicate startup events or when ANT+ is disabled.
      return;
    }
    if (!this.antStartPending) {
      return; // A late startup from a stopped/closed stick must not restart broadcasting.
    }
    const failedAttempts = this.antFailureCount;
    this.clearAntStartPending();
    this.logger.log(failedAttempts > 0
      ? `ANT+ stick opened after ${failedAttempts} failed attempt${failedAttempts === 1 ? '' : 's'}`
      : 'ANT+ stick opened');
    this.antStickClosed = false;
    this.antServer.start();
    this.resetAntRetryBackoff();
  }

  stopAnt() {
    this.clearAntStartPending();
    this.antStartQueued = false;
    if (this.antServer) {
      if (this.antServer.isRunning) {
        this.logger.log('stopping ANT+ server');
      }
      try {
        this.antServer.stop();
      } catch (err) {
        this.logger.error('failed to stop ANT+ server', err);
      }
    }
    if (this.antHrmMode === 'lazy') {
      this.antHrmLatchOpen = false;
      if (typeof this.antServer?.setHrmEnabled === 'function') {
        this.antServer.setHrmEnabled(false);
      }
    }
    if (typeof this.antStick?.close === 'function' && !this.antStickClosed) {
      this.antStickClosed = true;
      try {
        const result = this.antStick.close();
        if (result && typeof result.then === 'function') {
          const release = result.catch((err) => {
            this.logger.error('failed to close ANT+ stick', err);
          }).finally(() => {
            if (this.antStickReleasePromise === release) {
              this.antStickReleasePromise = null;
            }
          });
          this.antStickReleasePromise = release;
        }
      } catch (err) {
        this.logger.error('failed to close ANT+ stick', err);
      }
    }
  }

}

/**
 * Time (on the kinematics timeline) at which a revolution accumulator crossed
 * its most recent whole revolution during the sample that just ended.
 * @param {number} timeline - kinematics time at the end of the sample (seconds).
 * @param {number} dt - the sample's integrated gap (seconds).
 * @param {number} accumulator - fractional cumulative revolutions after the sample.
 * @param {number} revsPerSecond - rotation rate used for the sample.
 * @param {number} previousEvent - the previous event time (seconds).
 * @returns {number} event time in seconds, never earlier than previousEvent.
 */
function lastRevolutionTime(timeline, dt, accumulator, revsPerSecond, previousEvent) {
  const fraction = accumulator - Math.floor(accumulator); // Revolutions completed since the last whole one.
  const secondsSince = revsPerSecond > 0 ? fraction / revsPerSecond : 0;
  // The crossing happened inside this sample's window, so it cannot predate the
  // window. The timeline never moves backwards, so this backstop cannot freeze
  // the stamp; it only guards against floating-point edge cases.
  return Math.max(timeline - Math.min(secondsSince, dt), previousEvent);
}

function normalizeAdapterList(value) {
  if (!value) {
    return [];
  }
  if (Array.isArray(value)) {
    return value
      .map(item => normalizeAdapterName(item))
      .map(item => (item ? String(item).trim() : ''))
      .filter(Boolean);
  }
  if (typeof value === 'string') {
    return value
      .split(',')
      .map(item => normalizeAdapterName(item))
      .map(item => (item ? String(item).trim() : ''))
      .filter(Boolean);
  }
  return [];
}

function dedupeAdapters(list) {
  const seen = new Set();
  const result = [];
  list.forEach((adapter) => {
    if (!adapter || seen.has(adapter)) {
      return;
    }
    seen.add(adapter);
    result.push(adapter);
  });
  return result;
}

export function resolveServerAdapters(opts, multiRoleInfo) {
  const explicit = normalizeAdapterList(opts.serverAdapters);
  if (explicit.length) {
    return dedupeAdapters(explicit);
  }

  const normalizedServer = normalizeAdapterName(opts.serverAdapter) || opts.serverAdapter;
  const normalizedBike = normalizeAdapterName(opts.bikeAdapter) || opts.bikeAdapter;
  const primary = [];
  if (opts.serverAdapterExplicit === true && normalizedServer) {
    return dedupeAdapters([normalizedServer]);
  }
  if (opts.bleMultiOutput === false) {
    return dedupeAdapters(normalizedServer ? [normalizedServer] : []);
  }

  let detected = [];
  if (Array.isArray(opts.detectedAdapters)) {
    detected = opts.detectedAdapters;
  } else {
    try {
      const detection = detectAdapters();
      detected = detection.adapters || [];
    } catch (_error) {
      detected = [];
    }
  }
  if (!detected.length) {
    return dedupeAdapters(normalizedServer ? [normalizedServer] : []);
  }

  const normalizedDetected = detected
    .map(adapter => normalizeAdapterName(adapter) || adapter)
    .filter(Boolean);
  const nonBikeDetected = normalizedDetected.filter(adapter => adapter && adapter !== normalizedBike);
  const serverUsesBike = Boolean(normalizedServer && normalizedBike && normalizedServer === normalizedBike);
  const preferDetectedServer = Boolean(
    serverUsesBike &&
    nonBikeDetected.length &&
    !opts.serverAdapterExplicit
  );
  if (preferDetectedServer) {
    primary.push(nonBikeDetected[0]);
  } else if (normalizedServer) {
    primary.push(normalizedServer);
  } else if (nonBikeDetected[0]) {
    primary.push(nonBikeDetected[0]);
  } else if (normalizedBike) {
    primary.push(normalizedBike);
  }

  const adapters = [...primary];
  nonBikeDetected.forEach(normalized => adapters.push(normalized));
  if (multiRoleInfo?.capable && normalizedBike) {
    adapters.push(normalizedBike);
  }
  return dedupeAdapters(adapters);
}

// Teaching note: a tiny "deferred" promise helper so event handlers can
// trigger a reconnect while the main loop awaits a signal.
function createDeferred() {
  let resolve;
  const promise = new Promise((resolver) => {
    resolve = resolver;
  });
  return { promise, resolve, resolved: false };
}
