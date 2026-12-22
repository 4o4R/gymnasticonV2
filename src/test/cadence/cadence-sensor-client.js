import {EventEmitter} from 'events';

import test from '../support/tape.js';
import {CadenceSensorClient} from '../../cadence/cadence-sensor-client.js';

function createClient(options = {}) {
  const noble = new EventEmitter();
  return new CadenceSensorClient(noble, {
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

test('CadenceSensorClient uses standard CSC UUID defaults and honours overrides', t => {
  const defaults = createClient();
  t.equal(defaults.serviceUuid, '1816', 'defaults to the standard CSC service');
  t.equal(defaults.characteristicUuid, '2a5b', 'defaults to the standard CSC measurement characteristic');
  t.equal(defaults.matchesFilter({advertisement: {serviceUuids: ['1816']}}), true, 'matches a standard CSC advertiser');
  t.equal(defaults.matchesFilter({advertisement: {serviceUuids: ['181B']}}), false, 'does not match the legacy cadence service');

  const custom = createClient({serviceUuid: 'ABCD', characteristicUuid: '1234'});
  t.equal(custom.serviceUuid, 'abcd', 'normalizes the service UUID override');
  t.equal(custom.characteristicUuid, '1234', 'honours the characteristic UUID override');
  t.equal(custom.matchesFilter({advertisement: {serviceUuids: ['abcd']}}), true, 'matches the overridden service UUID');
  t.end();
});

test('CadenceSensorClient parses crank-only CSC measurements and calculates cadence', t => {
  const client = createClient();
  const stats = collectStats(client);

  client.onCadenceData(cscFrame({flags: 0x02, crankRevolutions: 5, crankEventTime: 1024}));
  t.equal(stats.length, 1, 'emits stats for the first crank sample');
  t.equal(stats[0].crankRevolutions, 5, 'reports cumulative crank revolutions');
  t.equal(stats[0].revolutionsSinceLastEvent, 0, 'has no delta without a previous sample');
  t.equal(stats[0].timeSinceLastEvent, 0, 'has no interval without a previous sample');
  t.equal(stats[0].cadenceRpm, 0, 'does not invent cadence without a previous sample');

  client.onCadenceData(cscFrame({flags: 0x02, crankRevolutions: 6, crankEventTime: 1536}));
  t.equal(stats[1].revolutionsSinceLastEvent, 1, 'computes the crank revolution delta');
  t.equal(stats[1].timeSinceLastEvent, 0.5, 'interprets event time in 1/1024 second units');
  t.equal(stats[1].cadenceRpm, 120, 'converts revolutions per second to RPM');

  client.onCadenceData(cscFrame({flags: 0x02, crankRevolutions: 7, crankEventTime: 2136}));
  t.equal(stats[2].timeSinceLastEvent, 600 / 1024, 'keeps fractional event intervals');
  t.equal(stats[2].cadenceRpm, 102, 'rounds cadence to whole RPM');
  t.end();
});

test('CadenceSensorClient skips wheel data in combined wheel+crank frames', t => {
  const client = createClient();
  const stats = collectStats(client);

  client.onCadenceData(cscFrame({
    flags: 0x03,
    wheelRevolutions: 0x11223344,
    wheelEventTime: 0x5566,
    crankRevolutions: 9,
    crankEventTime: 2048,
  }));
  t.equal(stats[0].crankRevolutions, 9, 'reads crank revolutions after the 6 wheel bytes');

  client.onCadenceData(cscFrame({
    flags: 0x03,
    wheelRevolutions: 0x01020304,
    wheelEventTime: 0x0506,
    crankRevolutions: 10,
    crankEventTime: 3072,
  }));
  t.equal(stats[1].crankRevolutions, 10, 'continues reading crank revolutions at offset 7');
  t.equal(stats[1].revolutionsSinceLastEvent, 1, 'uses only crank revolutions for the delta');
  t.equal(stats[1].timeSinceLastEvent, 1, 'uses only crank event time for the interval');
  t.equal(stats[1].cadenceRpm, 60, 'computes cadence from the crank fields');
  t.end();
});

test('CadenceSensorClient ignores wheel-only frames, missing flags, and truncated frames', t => {
  const client = createClient();
  const stats = collectStats(client);

  client.onCadenceData(cscFrame({flags: 0x01, wheelRevolutions: 42, wheelEventTime: 2048}));
  client.onCadenceData(cscFrame({flags: 0x00}));
  client.onCadenceData(Buffer.alloc(0));
  client.onCadenceData(Buffer.from([0x02]));
  client.onCadenceData(Buffer.from([0x02, 0x01, 0x02, 0x03]));
  client.onCadenceData(Buffer.from([0x03, 0x01, 0x00, 0x00, 0x00, 0xe8, 0x03]));

  t.equal(stats.length, 0, 'no stats are emitted for ignored or truncated frames');

  client.onCadenceData(cscFrame({flags: 0x02, crankRevolutions: 4, crankEventTime: 1024}));
  t.equal(stats.length, 1, 'a valid frame still parses after ignored frames');
  t.equal(stats[0].crankRevolutions, 4, 'parser state was not corrupted by ignored frames');
  t.end();
});

test('CadenceSensorClient handles event-time and crank-revolution wraparound', t => {
  const client = createClient();
  const stats = collectStats(client);

  client.onCadenceData(cscFrame({flags: 0x02, crankRevolutions: 65535, crankEventTime: 65000}));
  client.onCadenceData(cscFrame({flags: 0x02, crankRevolutions: 2, crankEventTime: 1000}));

  t.equal(stats[1].revolutionsSinceLastEvent, 3, 'wraps the 16-bit crank revolution counter');
  t.equal(stats[1].timeSinceLastEvent, 1.5, 'wraps the 16-bit event timer');
  t.equal(stats[1].cadenceRpm, 120, 'computes cadence across the wraparound');
  t.end();
});
