import {EventEmitter} from 'events';

import test from '../support/tape.js';
import {SpeedSensorClient} from '../../speed/speed-sensor-client.js';

function createClient(options = {}) {
  const noble = new EventEmitter();
  return new SpeedSensorClient(noble, {
    logger: {log() {}, warn() {}, error() {}},
    scanCoordinator: {acquire: async () => true, release: async () => false},
    statTimeout: 0,
    ...options,
  });
}

function cscFrame({flags, wheelRevolutions = 0, wheelEventTime = 0, crankRevolutions = 0, crankEventTime = 0}) {
  const hasWheel = Boolean(flags & 0x01);
  const hasCrank = Boolean(flags & 0x02);
  const buffer = Buffer.alloc(1 + (hasWheel ? 6 : 0) + (hasCrank ? 4 : 0));
  buffer[0] = flags;
  let offset = 1;
  if (hasWheel) {
    buffer.writeUInt32LE(wheelRevolutions >>> 0, offset);
    buffer.writeUInt16LE(wheelEventTime & 0xffff, offset + 4);
    offset += 6;
  }
  if (hasCrank) {
    buffer.writeUInt16LE(crankRevolutions & 0xffff, offset);
    buffer.writeUInt16LE(crankEventTime & 0xffff, offset + 2);
  }
  return buffer;
}

function collectStats(client) {
  const stats = [];
  client.on('stats', value => stats.push(value));
  return stats;
}

test('SpeedSensorClient uses standard CSC UUID defaults and honours overrides', t => {
  const defaults = createClient();
  t.equal(defaults.serviceUuid, '1816', 'defaults to the standard CSC service');
  t.equal(defaults.characteristicUuid, '2a5b', 'defaults to the standard CSC measurement characteristic');
  t.equal(defaults.matchesFilter({advertisement: {serviceUuids: ['1816']}}), true, 'matches a standard CSC advertiser');
  t.equal(defaults.matchesFilter({advertisement: {serviceUuids: ['181A']}}), false, 'does not match the legacy speed service');

  const custom = createClient({serviceUuid: 'ABCD', characteristicUuid: '1234'});
  t.equal(custom.serviceUuid, 'abcd', 'normalizes the service UUID override');
  t.equal(custom.characteristicUuid, '1234', 'honours the characteristic UUID override');
  t.equal(custom.matchesFilter({advertisement: {serviceUuids: ['abcd']}}), true, 'matches the overridden service UUID');
  t.end();
});

test('SpeedSensorClient parses wheel-only CSC measurements and computes speed', t => {
  const client = createClient();
  const stats = collectStats(client);

  client.onSpeedData(cscFrame({flags: 0x01, wheelRevolutions: 10, wheelEventTime: 1024}));
  t.equal(stats.length, 1, 'emits stats for the first wheel sample');
  t.equal(stats[0].wheelRevolutions, 10, 'reports cumulative wheel revolutions');
  t.equal(stats[0].revolutionsSinceLastEvent, 0, 'has no delta without a previous sample');
  t.equal(stats[0].timeSinceLastEvent, 0, 'has no interval without a previous sample');
  t.equal(stats[0].speedMps, 0, 'does not invent speed without a previous sample');
  t.equal(typeof stats[0].timestamp, 'number', 'includes a timestamp');

  client.onSpeedData(cscFrame({flags: 0x01, wheelRevolutions: 12, wheelEventTime: 2048}));
  t.equal(stats.length, 2, 'emits stats for the second wheel sample');
  t.equal(stats[1].revolutionsSinceLastEvent, 2, 'computes the revolution delta');
  t.equal(stats[1].timeSinceLastEvent, 1, 'interprets event time in 1/1024 second units');
  t.ok(Math.abs(stats[1].speedMps - 4.2) < 1e-9, 'uses the default 2.1m wheel circumference');

  client.onSpeedData(cscFrame({flags: 0x01, wheelRevolutions: 13, wheelEventTime: 2560}));
  t.equal(stats[2].timeSinceLastEvent, 0.5, 'handles sub-second event intervals');
  t.ok(Math.abs(stats[2].speedMps - 4.2) < 1e-9, 'calculates speed over the measured interval');
  t.end();
});

test('SpeedSensorClient parses wheel data from combined wheel+crank frames', t => {
  const client = createClient();
  const stats = collectStats(client);

  client.onSpeedData(cscFrame({
    flags: 0x03,
    wheelRevolutions: 20,
    wheelEventTime: 4096,
    crankRevolutions: 500,
    crankEventTime: 3000,
  }));
  t.equal(stats[0].wheelRevolutions, 20, 'reads wheel revolutions before the crank fields');

  client.onSpeedData(cscFrame({
    flags: 0x03,
    wheelRevolutions: 23,
    wheelEventTime: 5120,
    crankRevolutions: 505,
    crankEventTime: 3500,
  }));
  t.equal(stats[1].revolutionsSinceLastEvent, 3, 'uses only wheel revolutions for the delta');
  t.equal(stats[1].timeSinceLastEvent, 1, 'uses only wheel event time for the interval');
  t.ok(Math.abs(stats[1].speedMps - 6.3) < 1e-9, 'computes speed from the wheel fields');
  t.end();
});

test('SpeedSensorClient ignores frames without wheel data and truncated frames', t => {
  const client = createClient();
  const stats = collectStats(client);

  client.onSpeedData(cscFrame({flags: 0x02, crankRevolutions: 10, crankEventTime: 1024}));
  client.onSpeedData(cscFrame({flags: 0x00}));
  client.onSpeedData(Buffer.alloc(0));
  client.onSpeedData(Buffer.from([0x01]));
  client.onSpeedData(Buffer.from([0x01, 0x01, 0x02, 0x03, 0x04, 0x05]));
  client.onSpeedData(Buffer.from([0x03, 0x01, 0x02, 0x03, 0x04, 0x05]));

  t.equal(stats.length, 0, 'no stats are emitted for invalid or truncated frames');

  client.onSpeedData(cscFrame({flags: 0x01, wheelRevolutions: 4, wheelEventTime: 1024}));
  t.equal(stats.length, 1, 'a valid frame still parses after ignored frames');
  t.equal(stats[0].wheelRevolutions, 4, 'parser state was not corrupted by ignored frames');
  t.end();
});

test('SpeedSensorClient handles event-time and wheel-revolution wraparound', t => {
  const client = createClient();
  const stats = collectStats(client);

  client.onSpeedData(cscFrame({flags: 0x01, wheelRevolutions: 0xFFFFFFFE, wheelEventTime: 65000}));
  client.onSpeedData(cscFrame({flags: 0x01, wheelRevolutions: 1, wheelEventTime: 1000}));

  t.equal(stats[1].revolutionsSinceLastEvent, 3, 'wraps the 32-bit revolution counter');
  t.equal(stats[1].timeSinceLastEvent, 1.5, 'wraps the 16-bit event timer');
  t.ok(Math.abs(stats[1].speedMps - 4.2) < 1e-9, 'computes speed across the wraparound');
  t.end();
});

test('SpeedSensorClient honours the wheelCircumferenceM option', t => {
  const client = createClient({wheelCircumferenceM: 2.0});
  const stats = collectStats(client);

  client.onSpeedData(cscFrame({flags: 0x01, wheelRevolutions: 1, wheelEventTime: 1024}));
  client.onSpeedData(cscFrame({flags: 0x01, wheelRevolutions: 2, wheelEventTime: 2048}));

  t.ok(Math.abs(stats[1].speedMps - 2.0) < 1e-9, 'uses the configured wheel circumference');
  t.end();
});
