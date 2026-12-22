// ─────────────────────────────────────────────────────────────────────────────
// File: src/app/defaults.js
// Teaching note:
//   Keeping configuration defaults in a lightweight module lets the CLI and the
//   main app share values *without* pulling in heavy Bluetooth dependencies
//   before we have configured adapter environment variables.
// ─────────────────────────────────────────────────────────────────────────────

export const defaults = {
  // bike options
  bike: 'autodetect',            // allow Gymnasticon to pick a bike profile at runtime
  defaultBike: 'keiser',         // fallback profile when autodetect sees nothing
  bikeReceiveTimeout: 10,         // seconds without telemetry before reporting zero
  bikeDisconnectTimeout: 60,     // seconds without telemetry before reconnecting the bike
  bikeConnectTimeout: 30,        // seconds to wait while establishing a connection (was 0, caused infinite hangs)
  bikeAdapter: 'hci0',           // BLE adapter used to connect to the bike (BlueZ index)

  // flywheel bike options
  flywheelAddress: undefined,    // optional MAC filter for Flywheel discovery
  flywheelName: 'Flywheel 1',    // default BLE name when no MAC filter is provided

  // keiser bike options
  keiserAddress: undefined,      // optional MAC filter for Keiser discovery
  keiserEquipmentId: undefined,  // optional Keiser equipment ID (0-200) filter; survives MAC rotation

  // Schwinn IC4 / IC5 / IC8 address pinning
  ic4Address: undefined,         // optional MAC filter for IC4 / Schwinn 290 / IC Bike
  ic5Address: undefined,         // optional MAC filter for LifeFitness IC5
  ic8Address: undefined,         // optional MAC filter for IC8 / Bowflex C6

  // generic FTMS bike options
  ftmsAddress: undefined,        // optional MAC filter; otherwise any FTMS advertiser
  ftmsIdleTimeout: 600,          // seconds without pedalling before releasing the bike
  ftmsConsoleSleep: 240,         // seconds the console stays awake once released (SP900: ~238s measured)
  

  // peloton bike options
  pelotonPath: '/dev/ttyUSB0',   // serial device path for Peloton consoles

  // test bike options
  botPower: 0,                   // watts emitted by the bot simulator
  botCadence: 0,                 // RPM emitted by the bot simulator
  botHost: '0.0.0.0',            // UDP host for bot control
  botPort: 3000,                 // UDP port for bot control

  // server options
  serverAdapter: 'hci0',         // BLE adapter used to advertise Gymnasticon
  serverName: 'GymnasticonV2',   // Distinguish this bridge from nearby legacy Gymnasticon instances on BLE scans.
  serverPingInterval: 1,         // seconds between keep-alive power frames
  serverReconnectGrace: 60,      // keep receivers connected during a brief bike reconnection
  bleMultiOutput: undefined,     // auto-enable multi-adapter BLE mirroring when possible

  // ANT+ server options
  antDeviceId: 21234,            // deterministic default for ANT+ device ID
  antAuto: true,                 // auto-enable ANT+ when a stick is detected
  antEnabled: undefined,         // explicit override for ANT+ broadcasting (unset falls back to antAuto)
  antHrmEnabled: true,           // additive ANT+ heart-rate monitor broadcast
  antFeCEnabled: true,           // additive ANT+ FE-C indoor trainer broadcast (telemetry only)
  antSplitSpeedCadenceEnabled: true, // additive dedicated ANT+ bike speed/cadence broadcast

  // power adjustment (tune mis-calibrated bikes)
  powerScale: 1.0,               // multiplicative watt adjustment
  powerOffset: 0.0,              // additive watt adjustment

  // speed estimation fallback parameters
  speedFallback: {
    circumferenceM: 2.1,         // meters per wheel revolution (virtual tire)
    gearFactor: 3.0,             // crank-to-wheel ratio used for estimates
    min: 0,                      // clamp minimum estimated speed
    max: 25                      // clamp maximum estimated speed (~90 km/h)
  },

  // heart-rate options (auto = let runtime decide based on hardware)
  heartRateEnabled: undefined,
  heartRateAdapter: undefined,
  heartRateDevice: undefined,
  heartRateSource: 'auto',       // auto | bike (console broadcast) | sensor (BLE strap/watch)

  // external BLE sensor discovery
  // Core workout speed/cadence output remains on through bike telemetry and
  // cadence-derived speed. Optional BLE CSC sensors are opt-in to avoid extra
  // scanning on single-radio Raspberry Pi systems.
  speedSensorEnabled: false,
  speedSensorName: undefined,
  cadenceSensorEnabled: false,
  cadenceSensorName: undefined,
  sensorConnectTimeout: 8,

  // connection retry behavior
  connectionRetryDelay: 5000,   // milliseconds to wait before retrying a failed startup attempt
  connectionTimeout: 10000,     // milliseconds to wait for a BLE connection attempt
  connectionRetries: 3,         // maximum BLE connection retry attempts

  // runtime metrics/health tuning
  powerSmoothing: 0.8,          // exponential smoothing factor for reported power (0-1)
  healthCheckInterval: 5000,    // milliseconds between health monitor checks
};
