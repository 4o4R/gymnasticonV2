import test from '../support/tape.js';
import {AntServer, resolveDeviceId, toSpeedCadenceFields} from '../../servers/ant/index.js';

function fakeStick() {
  const writes = [];
  return {writes, write: (m) => writes.push(m)};
}

test('toSpeedCadenceFields converts seconds to 1/1024 s ticks and wraps at 16 bits', t => {
  t.deepEqual(toSpeedCadenceFields(
    {revolutions: 10, timestamp: 2},
    {revolutions: 70000, timestamp: 64.5},
  ), {
    crankEventTime: 2048,
    crankRevolutions: 10,
    wheelEventTime: (64.5 * 1024) & 0xffff,
    wheelRevolutions: 70000 & 0xffff,
  }, 'fields are scaled and wrapped like the ANT+ data page');
  t.deepEqual(toSpeedCadenceFields(), {
    crankEventTime: 0, crankRevolutions: 0, wheelEventTime: 0, wheelRevolutions: 0,
  }, 'missing snapshots broadcast zeros');
  t.end();
});

test('AntServer opens power and speed/cadence channels with distinct device ids', t => {
  const stick = fakeStick();
  const server = new AntServer(stick, {deviceId: undefined});
  t.equal(server.deviceId, 21234, 'undefined device id keeps the default');
  t.equal(server.speedCadenceDeviceId, 21235, 'speed/cadence sensor uses deviceId + 1');
  t.notEqual(server.channel, server.speedCadenceChannel, 'profiles use separate channels');
  t.equal(new AntServer(stick, {deviceId: 0xffff}).speedCadenceDeviceId, 1, 'wrapped id skips wildcard 0');

  server.start();
  t.ok(server.isRunning, 'server is running');
  t.equal(stick.writes.length, 10, 'five setup messages per channel');
  server.stop();
  t.notOk(server.isRunning, 'server stopped');
  t.equal(stick.writes.length, 14, 'close and unassign written for both channels');
  t.end();
});

test('AntServer keeps a numeric-string device id so existing pairings survive', t => {
  const server = new AntServer(fakeStick(), {deviceId: '34567'});
  t.equal(server.deviceId, 34567, 'legacy "34567" config broadcasts power as 34567');
  t.equal(server.speedCadenceDeviceId, 34568, 'speed/cadence sensor follows as 34568');
  t.equal(new AntServer(fakeStick(), {deviceId: 34567}).deviceId, 34567, 'numeric id unchanged');
  t.end();
});

test('resolveDeviceId falls back to the default only for missing or invalid ids', t => {
  t.equal(resolveDeviceId(undefined), 21234, 'undefined uses default');
  t.equal(resolveDeviceId(''), 21234, 'empty string uses default');
  t.equal(resolveDeviceId(' 11234 '), 11234, 'surrounding whitespace is ignored');
  t.equal(resolveDeviceId(65535), 65535, 'largest 16-bit id accepted');
  t.equal(resolveDeviceId(0), 21234, 'wildcard 0 rejected');
  t.equal(resolveDeviceId(70000), 21234, 'ids above 16 bits rejected');
  t.equal(resolveDeviceId('abc'), 21234, 'non-numeric text rejected');
  t.equal(resolveDeviceId(12.5), 21234, 'fractional id rejected');
  t.equal(resolveDeviceId(true), 21234, 'a boolean cannot become device id 1');
  t.equal(resolveDeviceId([34567]), 21234, 'an array cannot become a numeric id');
  t.equal(new AntServer(fakeStick(), {deviceId: {toString: null}}).deviceId, 21234,
    'a malformed JSON object does not prevent startup');
  t.end();
});

test('AntServer.updateMeasurement keeps crank/wheel state for the speed/cadence page', t => {
  const server = new AntServer(fakeStick());
  server.updateMeasurement({power: 200, cadence: 90, crank: {revolutions: 5, timestamp: 1}, wheel: {revolutions: 12, timestamp: 1.5}});
  t.equal(server.power, 200, 'power stored');
  t.deepEqual(server.speedCadence, {crankEventTime: 1024, crankRevolutions: 5, wheelEventTime: 1536, wheelRevolutions: 12}, 'speed/cadence fields stored');
  server.updateMeasurement({power: 210, cadence: 91});
  t.equal(server.speedCadence.wheelRevolutions, 12, 'power-only updates keep the last wheel data');
  server.updateMeasurement({power: 210, cadence: 91, wheel: {revolutions: 13, timestamp: 2}});
  t.equal(server.speedCadence.crankRevolutions, 5, 'wheel-only update keeps crank data');
  t.equal(server.speedCadence.wheelRevolutions, 13, 'wheel data updated');
  t.end();
});
