import {defaults} from './defaults.js'; // Pull pure data defaults without triggering BLE initialization.
import {getBikeTypes} from '../bikes/index.js'; // Import directly to avoid loading noble prematurely.

export const options = {
  'config': {
    describe: '<filename> load legacy options from json file',
    type: 'string',
  },
  'config-path': {
    describe: '<path> primary configuration file location',
    type: 'string',
    default: '/etc/gymnasticon.json',
  },

  'bike': {
    describe: '<type>',
    type: 'string',
    choices: getBikeTypes(),
    default: defaults.bike,
  },
  'default-bike': {
    describe: '<type> fallback bike profile when autodetect fails',
    type: 'string',
    choices: getBikeTypes().filter(type => type !== 'autodetect'),
    default: defaults.defaultBike,
  },

  'bike-connect-timeout': {
    describe: '<seconds>',
    type: 'number',
    default: defaults.bikeConnectTimeout,
  },
  'bike-receive-timeout': {
    describe: '<seconds> without bike telemetry before reporting zero',
    type: 'number',
    default: defaults.bikeReceiveTimeout,
  },
  'bike-disconnect-timeout': {
    describe: '<seconds> without bike telemetry before reconnecting (0 disables)',
    type: 'number',
    default: defaults.bikeDisconnectTimeout,
  },
  'server-reconnect-grace': {
    describe: '<seconds> to keep receivers connected during bike reconnection (0 stops immediately)',
    type: 'number',
    default: defaults.serverReconnectGrace,
  },
  'bike-adapter': {
    describe: '<name> for bike connection (auto-detected when omitted)',
  },

  'flywheel-address': {
    describe: '<macaddr>',
  },
  'flywheel-name': {
    describe: '<name>',
  },
  'keiser-address': {
    describe: '<macaddr> optional MAC filter for Keiser discovery',
  },
  'keiser-equipment-id': {
    describe: '<0-200> optional Keiser equipment ID filter (survives MAC rotation)',
    type: 'number',
  },
  'ic4-address': {
    describe: '<macaddr> optional MAC filter for Schwinn IC4 / IC Bike / Schwinn 290',
  },
  'ic5-address': {
    describe: '<macaddr> optional MAC filter for LifeFitness IC5',
  },
  'ic8-address': {
    describe: '<macaddr> optional MAC filter for Schwinn IC8 / Bowflex C6',
  },
  'ftms-address': {
    describe: '<macaddr> optional MAC filter for generic FTMS bikes',
  },
  'ftms-idle-timeout': {
    describe: '<seconds> release an idle FTMS bike so its console can sleep (0 disables)',
    type: 'number',
    default: defaults.ftmsIdleTimeout,
  },
  'ftms-console-sleep': {
    describe: '<seconds> how long the FTMS console stays awake on its own once released',
    type: 'number',
    default: defaults.ftmsConsoleSleep,
  },
  'peloton-path': {
    describe: '<path> usb serial device path',
    type: 'string',
    default: defaults.pelotonPath,
  },
  'bot-power': {
    describe: '<watts> initial bot power',
    type: 'number',
    default: defaults.botPower,
  },
  'bot-cadence': {
    describe: '<rpm> initial bot cadence',
    type: 'number',
    default: defaults.botCadence,
  },
  'bot-host': {
    describe: '<host> for power/cadence control over udp',
    type: 'string',
    default: defaults.botHost,
  },
  'bot-port': {
    describe: '<port> for power/cadence control over udp',
    type: 'number',
    default: defaults.botPort,
  },

  'server-adapter': {
    describe: '<name> for app connection (auto-detected when omitted)',
  },
  'server-adapters': {
    describe: '<list> optional comma-separated adapters for BLE output mirroring',
    type: 'string',
  },
  'ble-multi-output': {
    describe: 'mirror BLE advertising across multiple adapters when available (auto when omitted)',
    type: 'boolean',
    default: defaults.bleMultiOutput,
  },
  'server-name': {
    describe: '<name> used for Bluetooth advertisement',
    default: defaults.serverName,
  },
  'server-ping-interval': {
    describe: '<seconds> ping app when user not pedaling',
    type: 'number',
    default: defaults.serverPingInterval,
  },
  'ant-device-id': {
    describe: '<id> ANT+ device id for bike power broadcast',
    type: 'number',
    default: defaults.antDeviceId,
  },
  'ant-auto': {
    describe: 'auto-enable ANT+ when a compatible stick is detected',
    type: 'boolean',
    default: defaults.antAuto,
  },
  'ant-plus': {
    describe: 'force-enable ANT+ broadcasting regardless of auto detection',
    type: 'boolean',
  },
  'ant-enabled': {
    describe: 'explicitly enable or disable ANT+ broadcasting',
    type: 'boolean',
  },
  'ant-hrm-enabled': {
    describe: 'broadcast an additive ANT+ heart-rate monitor channel',
    type: 'boolean',
    default: defaults.antHrmEnabled,
  },
  'ant-fe-c-enabled': {
    describe: 'broadcast an additive ANT+ FE-C indoor trainer channel (telemetry only)',
    type: 'boolean',
    default: defaults.antFeCEnabled,
  },
  'ant-split-speed-cadence-enabled': {
    describe: 'broadcast additive dedicated ANT+ bike speed and cadence channels',
    type: 'boolean',
    default: defaults.antSplitSpeedCadenceEnabled,
  },
  'power-scale': {
    describe: '<value> scale watts by this multiplier',
    type: 'number',
    default: defaults.powerScale,
  },
  'power-offset': {
    describe: '<value> add this value to watts',
    type: 'number',
    default: defaults.powerOffset,
  },
  'speed-circumference': {
    describe: '<meters> virtual wheel circumference for speed estimation',
    type: 'number',
    default: defaults.speedFallback.circumferenceM,
  },
  'speed-gear-factor': {
    describe: '<ratio> crank-to-wheel gear factor for speed estimation',
    type: 'number',
    default: defaults.speedFallback.gearFactor,
  },
  'speed-min': {
    describe: '<m/s> minimum estimated speed',
    type: 'number',
    default: defaults.speedFallback.min,
  },
  'speed-max': {
    describe: '<m/s> maximum estimated speed',
    type: 'number',
    default: defaults.speedFallback.max,
  },

  'heart-rate-device': {
    describe: '<name> optional heart-rate monitor name filter',
    type: 'string',
  },
  'heart-rate-adapter': {
    describe: '<name> optional Bluetooth adapter dedicated to heart-rate scanning',
    type: 'string',
  },
  'heart-rate-enabled': {
    describe: 'force-enable or disable heart-rate rebroadcast (auto when omitted)',
    type: 'boolean',
  },
  'heart-rate-source': {
    describe: '<auto|bike|sensor> choose console broadcast heart rate, BLE sensor heart rate, or auto',
    type: 'string',
    choices: ['auto', 'bike', 'sensor'],
    default: defaults.heartRateSource,
  },
  'speed-sensor-enabled': {
    describe: 'enable optional BLE Cycling Speed and Cadence wheel data (disabled by default)',
    type: 'boolean',
    default: defaults.speedSensorEnabled,
  },
  'speed-sensor-name': {
    describe: '<name> optional name filter for the BLE speed/CSC sensor',
    type: 'string',
  },
  'cadence-sensor-enabled': {
    describe: 'enable optional BLE Cycling Speed and Cadence crank data (disabled by default)',
    type: 'boolean',
    default: defaults.cadenceSensorEnabled,
  },
  'cadence-sensor-name': {
    describe: '<name> optional name filter for the BLE cadence/CSC sensor',
    type: 'string',
  },
  'sensor-connect-timeout': {
    describe: '<seconds> optional external speed/cadence sensor scan window',
    type: 'number',
    default: defaults.sensorConnectTimeout,
  },
  'power-smoothing': {
    describe: '<0-1> exponential smoothing factor for power output',
    type: 'number',
    default: defaults.powerSmoothing,
  },
  'health-check-interval': {
    describe: '<ms> interval for health monitor checks',
    type: 'number',
    default: defaults.healthCheckInterval,
  },
  'connection-timeout': {
    describe: '<ms> timeout for BLE connection attempts',
    type: 'number',
    default: defaults.connectionTimeout,
  },
  'connection-retries': {
    describe: '<count> maximum BLE connection retries',
    type: 'number',
    default: defaults.connectionRetries,
  },
  'connection-retry-delay': {
    describe: '<ms> wait before retrying bike startup after a failure',
    type: 'number',
    default: defaults.connectionRetryDelay,
  }
};
