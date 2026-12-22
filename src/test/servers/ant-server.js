import test from '../support/tape.js';
import {loadDependency, toDefaultExport} from '../../util/optional-deps.js';
import {
  AntServer,
  allocateDeviceIds,
  buildFeGeneralPage,
  buildFeTrainerPage,
  buildFecIdentityPage,
  buildHrmPage,
  buildPowerCommonPage,
  buildPowerPage,
  buildSplitCadencePage,
  buildSplitSpeedPage,
  resolveDeviceId,
  toSpeedCadenceFields,
} from '../../servers/ant/index.js';

const Ant = toDefaultExport(loadDependency('gd-ant-plus', '../../../stubs/gd-ant-plus.cjs', import.meta));

function fakeStick() {
  const writes = [];
  return {writes, write: (m) => writes.push(m)};
}

function decodeAntMessage(buffer) {
  const length = buffer[1];
  const messageId = buffer[2];
  const payload = [...buffer.subarray(3, 3 + length)];
  const checksum = buffer[3 + length];
  let expected = 0;
  for (let i = 0; i < 3 + length; i++) {
    expected = (expected ^ buffer[i]) & 0xff;
  }
  return {length, messageId, payload, checksum, checksumValid: checksum === expected};
}

function trackAntMessages() {
  const Messages = Ant.Messages;
  const originals = {
    assignChannel: Messages.assignChannel,
    setDevice: Messages.setDevice,
    setFrequency: Messages.setFrequency,
    setPeriod: Messages.setPeriod,
    openChannel: Messages.openChannel,
    closeChannel: Messages.closeChannel,
    unassignChannel: Messages.unassignChannel,
    broadcastData: Messages.broadcastData,
  };
  const calls = [];
  const record = (name) => (...args) => {
    calls.push({name, channel: args[0], args});
    return originals[name].apply(Messages, args);
  };
  for (const name of Object.keys(originals)) {
    if (name !== 'broadcastData') {
      Messages[name] = record(name);
    }
  }
  Messages.broadcastData = (data) => {
    const buffer = Buffer.from(data);
    calls.push({name: 'broadcastData', data, buffer});
    return buffer;
  };
  return {
    calls,
    restore() {
      Object.assign(Messages, originals);
    },
  };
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

test('AntServer opens all default profiles with distinct device ids and channels', t => {
  const stick = fakeStick();
  const server = new AntServer(stick, {deviceId: undefined});
  t.equal(server.deviceId, 21234, 'undefined device id keeps the default');
  t.equal(server.speedCadenceDeviceId, 21235, 'combined sensor uses deviceId + 1');
  t.equal(server.hrDeviceId, 21236, 'HRM uses deviceId + 2');
  t.equal(server.heartRateDeviceId, 21236, 'heartRateDeviceId aliases hrDeviceId');
  t.equal(server.speedDeviceId, 21237, 'Bike Speed uses deviceId + 3');
  t.equal(server.cadenceDeviceId, 21238, 'Bike Cadence uses deviceId + 4');
  t.equal(server.fecDeviceId, 21239, 'FE-C uses deviceId + 5');
  t.deepEqual(
    [server.channel, server.speedCadenceChannel, server.hrChannel, server.speedChannel, server.cadenceChannel, server.fecChannel],
    [1, 2, 3, 4, 5, 6],
    'profiles use separate default channels',
  );

  server.start();
  t.ok(server.isRunning, 'server is running');
  t.equal(stick.writes.length, 30, 'five setup messages for each of six channels');
  server.start();
  t.equal(stick.writes.length, 30, 'start is idempotent while running');
  server.stop();
  t.notOk(server.isRunning, 'server stopped');
  t.equal(stick.writes.length, 42, 'close and unassign written for all six channels');
  server.stop();
  t.equal(stick.writes.length, 42, 'stop is idempotent when already stopped');
  t.end();
});

test('AntServer configures every channel with the ANT+ spec device type, period, RF and id', t => {
  const stick = fakeStick();
  const server = new AntServer(stick);
  const expected = [
    {channel: 1, deviceId: 21234, deviceType: 0x0b, period: 8182},
    {channel: 2, deviceId: 21235, deviceType: 0x79, period: 8086},
    {channel: 3, deviceId: 21236, deviceType: 0x78, period: 8070},
    {channel: 4, deviceId: 21237, deviceType: 0x7b, period: 8118},
    {channel: 5, deviceId: 21238, deviceType: 0x7a, period: 8102},
    {channel: 6, deviceId: 21239, deviceType: 0x11, period: 8192},
  ];
  server.start();
  const setup = stick.writes.slice(0, 30).map(decodeAntMessage);
  t.ok(setup.every(m => m.checksumValid), 'every setup message has a valid checksum');
  for (const profile of expected) {
    const channelMessages = setup.filter(m => m.payload[0] === profile.channel);
    t.deepEqual(channelMessages.map(m => m.messageId), [0x42, 0x51, 0x45, 0x43, 0x4b],
      `channel ${profile.channel} setup order is assign, id, frequency, period, open`);
    t.deepEqual(channelMessages[0].payload, [profile.channel, 0x10, 0x00],
      `channel ${profile.channel} assigned as bidirectional transmit on ANT+ network 0`);
    t.deepEqual(channelMessages[1].payload,
      [profile.channel, profile.deviceId & 0xff, (profile.deviceId >> 8) & 0xff, profile.deviceType, 0x01],
      `channel ${profile.channel} device id, type ${profile.deviceType}, transmission type independent channel`);
    t.deepEqual(channelMessages[2].payload, [profile.channel, 57],
      `channel ${profile.channel} uses ANT+ RF channel 57 (2457 MHz)`);
    t.deepEqual(channelMessages[3].payload, [profile.channel, profile.period & 0xff, (profile.period >> 8) & 0xff],
      `channel ${profile.channel} period is ${profile.period}`);
    t.deepEqual(channelMessages[4].payload, [profile.channel],
      `channel ${profile.channel} opened`);
  }
  t.equal(setup.filter(m => m.messageId === 0x43 && m.payload[0] === 4)[0].payload[1] | (setup.filter(m => m.messageId === 0x43 && m.payload[0] === 4)[0].payload[2] << 8), 8118,
    'Bike Speed (0x7B) period is 8118');
  t.equal(setup.filter(m => m.messageId === 0x43 && m.payload[0] === 5)[0].payload[1] | (setup.filter(m => m.messageId === 0x43 && m.payload[0] === 5)[0].payload[2] << 8), 8102,
    'Bike Cadence (0x7A) period is 8102');
  server.stop();
  const teardown = stick.writes.slice(30).map(decodeAntMessage);
  t.deepEqual(teardown.filter(m => m.messageId === 0x4c).map(m => m.payload[0]), [1, 2, 3, 4, 5, 6], 'all channels closed on stop');
  t.deepEqual(teardown.filter(m => m.messageId === 0x41).map(m => m.payload[0]), [1, 2, 3, 4, 5, 6], 'all channels unassigned on stop');
  t.ok(teardown.every(m => m.checksumValid), 'teardown messages have valid checksums');
  t.end();
});

test('AntServer allocates unique device ids around the 65535 wrap boundary', t => {
  t.deepEqual(allocateDeviceIds(65530), {
    power: 65530, speedCadence: 65531, hr: 65532, speed: 65533, cadence: 65534, fec: 65535,
  }, '65530..65535 stay contiguous');
  t.deepEqual(allocateDeviceIds(65533), {
    power: 65533, speedCadence: 65534, hr: 65535, speed: 1, cadence: 2, fec: 3,
  }, 'wrapping skips wildcard 0 and continues at 1');
  t.deepEqual(allocateDeviceIds(65535), {
    power: 65535, speedCadence: 1, hr: 2, speed: 3, cadence: 4, fec: 5,
  }, 'base 65535 starts the sequence at 1');
  t.deepEqual(allocateDeviceIds(1), {
    power: 1, speedCadence: 2, hr: 3, speed: 4, cadence: 5, fec: 6,
  }, 'base id 1 has no collision');
  for (let base = 65530; base <= 65535; base++) {
    for (const checkBase of [base, 1]) {
      const ids = allocateDeviceIds(checkBase);
      const values = Object.values(ids);
      t.equal(new Set(values).size, values.length, `base ${checkBase} ids are unique`);
      t.ok(values.every(id => id >= 1 && id <= 65535), `base ${checkBase} ids are valid non-wildcard ids`);
    }
  }
  const server = new AntServer(fakeStick(), {deviceId: 0xfffd});
  t.equal(server.speedDeviceId, 1, 'Bike Speed wraps to 1');
  t.equal(server.cadenceDeviceId, 2, 'Bike Cadence does not collide with Bike Speed');
  t.equal(server.fecDeviceId, 3, 'FE-C continues after cadence');
  t.end();
});

test('AntServer supports channel overrides and disabled profiles', t => {
  const tracker = trackAntMessages();
  try {
    const override = new AntServer(fakeStick(), {hrChannel: 7, speedChannel: 8});
    t.equal(override.channel, 1, 'power channel default kept');
    t.equal(override.hrChannel, 7, 'HRM channel overridden');
    t.equal(override.speedChannel, 8, 'speed channel overridden');
    t.equal(override.cadenceChannel, 5, 'cadence channel default kept');
    t.equal(override.fecChannel, 6, 'FE-C channel default kept');

    const stick = fakeStick();
    const server = new AntServer(stick, {fecEnabled: false, hrmEnabled: false, splitSpeedCadenceEnabled: false});
    t.equal(server.hrmEnabled, false, 'HRM disabled');
    t.equal(server.splitSpeedCadenceEnabled, false, 'split speed/cadence disabled');
    t.equal(server.fecEnabled, false, 'FE-C disabled');
    t.equal(server.hrmInterval, null, 'no HRM timer when disabled');
    t.equal(server.fecInterval, null, 'no FE-C timer when disabled');
    server.start();
    t.equal(stick.writes.length, 10, 'only power and combined profiles are set up');
    const assigned = tracker.calls.filter(c => c.name === 'assignChannel').map(c => c.channel);
    t.deepEqual(assigned, [1, 2], 'only power and combined channels opened');
    server.stop();
    const closed = tracker.calls.filter(c => c.name === 'closeChannel').map(c => c.channel);
    t.deepEqual(closed, [1, 2], 'only power and combined channels closed');
    const unassigned = tracker.calls.filter(c => c.name === 'unassignChannel').map(c => c.channel);
    t.deepEqual(unassigned, [1, 2], 'only power and combined channels unassigned');
    t.equal(stick.writes.length, 14, 'close and unassign for the two channels');
  } finally {
    tracker.restore();
  }

  const fecTracker = trackAntMessages();
  try {
    const stick = fakeStick();
    const server = new AntServer(stick, {fecEnabled: false});
    t.equal(server.fecInterval, null, 'FE-C timer omitted when fecEnabled is false');
    t.ok(server.hrmInterval, 'HRM timer still created');
    server.start();
    t.equal(stick.writes.length, 25, 'five profiles are set up');
    const assigned = fecTracker.calls.filter(c => c.name === 'assignChannel').map(c => c.channel);
    t.deepEqual(assigned, [1, 2, 3, 4, 5], 'FE-C channel 6 not opened');
    server.stop();
    t.equal(stick.writes.length, 35, 'stop closes the five opened channels');
  } finally {
    fecTracker.restore();
  }
  t.end();
});

test('AntServer setHrmEnabled() synchronizes the HRM channel while broadcasting', t => {
  const tracker = trackAntMessages();
  try {
    const stick = fakeStick();
    const server = new AntServer(stick, {hrmEnabled: false, fecEnabled: false, splitSpeedCadenceEnabled: false});
    server.start();
    t.equal(stick.writes.length, 10, 'two base profiles configured');

    server.setHrmEnabled(true);
    t.equal(server.hrmEnabled, true, 'HRM flag enabled');
    t.equal(stick.writes.length, 15, 'HRM channel setup messages written immediately');
    const opened = tracker.calls.filter(c => c.name === 'openChannel' && c.channel === 3);
    t.equal(opened.length, 1, 'HRM channel opened on the running server');

    server.setHrmEnabled(false);
    t.equal(server.hrmEnabled, false, 'HRM flag disabled');
    t.equal(server.hrmInterval, null, 'HRM timer removed');
    t.equal(stick.writes.length, 17, 'close and unassign written for the HRM channel');
    const closed = tracker.calls.filter(c => c.name === 'closeChannel').map(c => c.channel);
    t.deepEqual(closed, [3], 'only the HRM channel was closed');

    server.stop();
    const closedAfterStop = tracker.calls.filter(c => c.name === 'closeChannel').map(c => c.channel);
    t.deepEqual(closedAfterStop, [3, 1, 2], 'stop does not close the already-disabled HRM channel twice');
  } finally {
    tracker.restore();
  }
  t.end();
});

test('AntServer keeps a numeric-string device id so existing pairings survive', t => {
  const server = new AntServer(fakeStick(), {deviceId: '34567'});
  t.equal(server.deviceId, 34567, 'legacy "34567" config broadcasts power as 34567');
  t.equal(server.speedCadenceDeviceId, 34568, 'combined sensor follows as 34568');
  t.equal(server.hrDeviceId, 34569, 'HRM follows as 34569');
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

test('AntServer.updateMeasurement keeps crank/wheel state and stores FE fields', t => {
  const server = new AntServer(fakeStick());
  t.equal(server.speed, 0, 'speed defaults to 0');
  t.equal(server.distanceMeters, 0, 'distance defaults to 0');
  t.equal(server.elapsedSeconds, 0, 'elapsed time defaults to 0');
  server.updateMeasurement({
    power: 200,
    cadence: 90,
    crank: {revolutions: 5, timestamp: 1},
    wheel: {revolutions: 12, timestamp: 1.5},
    speed: 7.5,
    distanceMeters: 1234.5,
    elapsedSeconds: 42,
  });
  t.equal(server.power, 200, 'power stored');
  t.equal(server.cadence, 90, 'cadence stored');
  t.deepEqual(server.speedCadence, {crankEventTime: 1024, crankRevolutions: 5, wheelEventTime: 1536, wheelRevolutions: 12}, 'speed/cadence fields stored');
  t.equal(server.speed, 7.5, 'virtual speed stored');
  t.equal(server.distanceMeters, 1234.5, 'distance stored');
  t.equal(server.elapsedSeconds, 42, 'elapsed time stored');
  server.updateMeasurement({power: 210, cadence: 91});
  t.equal(server.speedCadence.wheelRevolutions, 12, 'power-only updates keep the last wheel data');
  t.equal(server.speed, 0, 'omitted speed defaults to 0');
  t.equal(server.distanceMeters, 0, 'omitted distance defaults to 0');
  t.equal(server.elapsedSeconds, 0, 'omitted elapsed time defaults to 0');
  server.updateMeasurement({power: 210, cadence: 91, wheel: {revolutions: 13, timestamp: 2}});
  t.equal(server.speedCadence.crankRevolutions, 5, 'wheel-only update keeps crank data');
  t.equal(server.speedCadence.wheelRevolutions, 13, 'wheel data updated');
  server.updateMeasurement({speed: NaN, distanceMeters: 'abc', elapsedSeconds: Infinity});
  t.equal(server.speed, 0, 'non-finite speed stores 0');
  t.equal(server.distanceMeters, 0, 'non-numeric distance stores 0');
  t.equal(server.elapsedSeconds, 0, 'infinite elapsed time stores 0');
  t.end();
});

test('AntServer.updateHeartRate clamps to an integer 0..255', t => {
  const server = new AntServer(fakeStick());
  t.equal(server.heartRate, 0, 'heart rate starts at 0');
  server.updateHeartRate(150);
  t.equal(server.heartRate, 150, 'valid heart rate stored');
  server.updateHeartRate(150.6);
  t.equal(server.heartRate, 151, 'fractional heart rate rounds');
  server.updateHeartRate(300);
  t.equal(server.heartRate, 255, 'high heart rate clamps to 255');
  server.updateHeartRate(-5);
  t.equal(server.heartRate, 0, 'negative heart rate stores 0');
  server.updateHeartRate(NaN);
  t.equal(server.heartRate, 0, 'NaN stores 0');
  server.updateHeartRate(Infinity);
  t.equal(server.heartRate, 0, 'Infinity stores 0');
  server.updateHeartRate('abc');
  t.equal(server.heartRate, 0, 'non-numeric stores 0');
  server.updateHeartRate(88.2);
  t.equal(server.heartRate, 88, 'heart rate stores an integer');
  t.end();
});

test('buildPowerPage encodes page 0x10 fields little-endian', t => {
  const page = buildPowerPage({eventCount: 5, cadence: 90.6, accumulatedPower: 0x1234, power: 250});
  t.equal(page.length, 8, 'power page is 8 bytes');
  t.deepEqual(page, [0x10, 5, 0xff, 91, 0x34, 0x12, 0xfa, 0x00], 'page fields encoded correctly');
  t.deepEqual(buildPowerPage({cadence: 300}), [0x10, 0, 0xff, 0xfe, 0, 0, 0, 0], 'cadence clamps to 254 instead of the invalid sentinel');
  t.equal(buildPowerPage({cadence: NaN})[3], 0, 'non-finite cadence falls back to 0');
  t.deepEqual(buildPowerPage({power: 0xffff}).slice(6), [0xff, 0xff], 'power little-endian bytes');
  t.deepEqual(buildPowerPage({power: -5}).slice(6), [0, 0], 'negative power clamps to 0 instead of wrapping');
  t.end();
});

test('buildHrmPage encodes page 0 defaults and page 1 cumulative operating time', t => {
  const defaultPage = buildHrmPage({beatEventTime: 0xabcd, beatCount: 0x1ff, heartRate: 150});
  t.equal(defaultPage.length, 8, 'HRM page is 8 bytes');
  t.deepEqual(defaultPage, [0x00, 0xff, 0xff, 0xff, 0xcd, 0xab, 0xff, 150],
    'page 0 reserves bytes 1-3 (0xFF) and carries beat event time, beat count and heart rate');
  const operatingPage = buildHrmPage({
    page: 0x01,
    operatingTime: 0x123456,
    beatEventTime: 0xabcd,
    beatCount: 0x1ff,
    heartRate: 150,
  });
  t.deepEqual(operatingPage, [0x01, 0x56, 0x34, 0x12, 0xcd, 0xab, 0xff, 150],
    'page 1 carries cumulative operating time in bytes 1-3');
  t.deepEqual(buildHrmPage({page: 1, toggle: true, operatingTime: 1}),
    [0x81, 1, 0, 0, 0, 0, 0, 0], 'page change toggle sets bit 7 of the page byte');
  const common = {beatEventTime: 0xabcd, beatCount: 0x1ff, heartRate: 150};
  const manufacturerPage = buildHrmPage({
    page: 0x02,
    manufacturerId: 0x1234,
    serialNumber: 0x01020304,
    ...common,
  });
  t.deepEqual(manufacturerPage, [0x02, 0x34, 0x04, 0x03, 0xcd, 0xab, 0xff, 150],
    'page 2 carries 8-bit manufacturer ID and 16-bit little-endian serial');
  t.equal(manufacturerPage[1], 0x34, 'manufacturer ID keeps its low 8 bits');
  t.deepEqual(manufacturerPage.slice(4), defaultPage.slice(4),
    'page 2 common bytes match page 0 for the same inputs');
  t.deepEqual(buildHrmPage({page: 2, toggle: true, manufacturerId: 0x1234, serialNumber: 0x01020304, ...common}),
    [0x82, 0x34, 0x04, 0x03, 0xcd, 0xab, 0xff, 150],
    'page 2 toggle sets bit 7 of the page byte');
  const productPage = buildHrmPage({
    page: 0x03,
    hwVersion: 2,
    swRevMain: 3,
    modelNumber: 0x5678,
    ...common,
  });
  t.deepEqual(productPage, [0x03, 2, 3, 0x78, 0xcd, 0xab, 0xff, 150],
    'page 3 carries hardware, software and model bytes');
  t.deepEqual(productPage.slice(4), defaultPage.slice(4),
    'page 3 common bytes match page 0 for the same inputs');
  t.deepEqual(buildHrmPage({page: 3, toggle: true, hwVersion: 2, swRevMain: 3, modelNumber: 0x5678, ...common}),
    [0x83, 2, 3, 0x78, 0xcd, 0xab, 0xff, 150],
    'page 3 toggle sets bit 7 of the page byte');
  t.equal(buildHrmPage({heartRate: 0})[7], 0, 'unknown heart rate is 0');
  t.equal(buildHrmPage({heartRate: 300})[7], 255, 'heart rate clamps to 255');
  t.end();
});

test('buildSplitSpeedPage and buildSplitCadencePage encode dedicated page 0 layouts', t => {
  const speed = buildSplitSpeedPage({wheelEventTime: 0x1234, wheelRevolutions: 0xabcd});
  t.equal(speed.length, 8, 'speed page is 8 bytes');
  t.deepEqual(speed, [0x00, 0xff, 0xff, 0xff, 0x34, 0x12, 0xcd, 0xab], 'speed page fields encoded correctly');
  const cadence = buildSplitCadencePage({crankEventTime: 0xffff, crankRevolutions: 70000});
  t.equal(cadence.length, 8, 'cadence page is 8 bytes');
  t.deepEqual(cadence, [0x00, 0xff, 0xff, 0xff, 0xff, 0xff, 0x70, 0x11], 'cadence fields wrap at 16 bits');
  t.end();
});

test('buildFeGeneralPage encodes elapsed time, distance, speed, heart rate, and capability state', t => {
  const page = buildFeGeneralPage({elapsedSeconds: 12.4, distanceMeters: 1234.9, speedMps: 10.1234, heartRate: 150});
  t.equal(page.length, 8, 'general FE page is 8 bytes');
  t.deepEqual(page, [0x10, 0x19, 0x31, 0xd2, 0x8b, 0x27, 0x96, 0x3d], 'general FE page fields encoded correctly');
  t.equal(page[1] & 0x1f, 25, 'equipment type byte carries trainer type 25');
  t.equal(page[1] & 0xe0, 0, 'equipment type reserved bits 5-7 are clear');
  t.equal(page[7] & 0x08, 0x08, 'virtual speed flag lives in capability byte bit 3');
  t.deepEqual(
    buildFeGeneralPage({}),
    [0x10, 0x19, 0x00, 0x00, 0x00, 0x00, 0xff, 0x3c],
    'missing heart rate reports 0xff and clears the HR capability bit',
  );
  t.deepEqual(
    buildFeGeneralPage({speedMps: 1000}).slice(4, 6),
    [0xff, 0xff],
    'high speed clamps to 65535',
  );
  t.deepEqual(
    buildFeGeneralPage({speedMps: -3}).slice(4, 6),
    [0x00, 0x00],
    'negative speed clamps to 0',
  );
  t.equal(buildFeGeneralPage({elapsedSeconds: 64})[2], 0, 'elapsed time wraps at 8 bits');
  t.equal(buildFeGeneralPage({distanceMeters: 256})[3], 0, 'distance wraps at 8 bits');
  t.deepEqual(
    buildFeGeneralPage({speedMps: 10.1236}).slice(4, 6),
    [0x8c, 0x27],
    'speed is rounded before encoding',
  );
  t.end();
});

test('buildFeTrainerPage encodes event count, cadence, power, status, and flags', t => {
  const page = buildFeTrainerPage({eventCount: 0x107, cadence: 90.6, accumulatedPower: 0x1234, power: 250});
  t.equal(page.length, 8, 'trainer FE page is 8 bytes');
  // ANT+ FE-C profile page 25 flags: low nibble 0 (no target power), high
  // nibble 3 (FE state In Use) = 0x30.
  t.deepEqual(page, [0x19, 0x07, 91, 0x34, 0x12, 0xfa, 0x00, 0x30], 'trainer page fields encoded correctly');
  t.deepEqual(
    buildFeTrainerPage({cadence: NaN, power: 5000, status: 0}),
    [0x19, 0, 0xff, 0, 0, 0xff, 0x0f, 0x30],
    'cadence uses 0xff when non-finite and power clamps to 12 bits',
  );
  t.deepEqual(
    buildFeTrainerPage({power: 5000, status: 3}).slice(5, 7),
    [0xff, 0x3f],
    'trainer status occupies the high nibble',
  );
  t.equal(buildFeTrainerPage({cadence: -5})[2], 0, 'negative cadence clamps to 0');
  t.end();
});

test('common identity pages encode manufacturer and product information', t => {
  const manufacturer = buildPowerCommonPage({
    page: 0x50,
    hwVersion: 2,
    manufacturerId: 0x1234,
    modelNumber: 0x5678,
  });
  t.equal(manufacturer.length, 8, '0x50 page is 8 bytes');
  t.deepEqual(manufacturer, [0x50, 0xff, 0xff, 2, 0x34, 0x12, 0x78, 0x56], 'manufacturer page fields');
  const product = buildPowerCommonPage({page: 0x51, swRevSup: 5, swRevMain: 3, serialNumber: 0x01020304});
  t.equal(product.length, 8, '0x51 page is 8 bytes');
  t.deepEqual(product, [0x51, 0xff, 5, 3, 0x04, 0x03, 0x02, 0x01], 'product page fields');
  t.deepEqual(
    buildFecIdentityPage({page: 0x50}),
    [0x50, 0xff, 0xff, 1, 0xff, 0xff, 1, 0],
    'FE-C manufacturer page defaults',
  );
  t.deepEqual(
    buildFecIdentityPage({page: 0x51}),
    [0x51, 0xff, 0xff, 1, 1, 0, 0, 0],
    'FE-C product page defaults',
  );
  t.end();
});

test('AntServer broadcasts configured identity values in common pages', t => {
  const tracker = trackAntMessages();
  try {
    const stick = fakeStick();
    const server = new AntServer(stick, {
      hwVersion: 2,
      manufacturerId: 0x1234,
      modelNumber: 0x5678,
      swRevSup: 5,
      swRevMain: 3,
      serialNumber: 0x01020304,
    });
    for (let i = 0; i < 130; i++) {
      server.onBroadcastInterval();
    }
    t.deepEqual([...stick.writes[98]], [1, 0x50, 0xff, 0xff, 2, 0x34, 0x12, 0x78, 0x56],
      'power 0x50 manufacturer page uses configured identity');
    t.deepEqual([...stick.writes[99]], [1, 0x51, 0xff, 5, 3, 0x04, 0x03, 0x02, 0x01],
      'power 0x51 product page uses configured identity');
  } finally {
    tracker.restore();
  }
  t.end();
});

test('AntServer HRM broadcasts page 0 defaults and interleaves pages 1-3', t => {
  const tracker = trackAntMessages();
  try {
    const stick = fakeStick();
    const server = new AntServer(stick);
    server.updateHeartRate(150);
    let page1OperatingTime = null;
    const tick = () => {
      server.onHrmInterval();
      const latest = stick.writes[stick.writes.length - 1];
      const page = latest[1] & 0x7f;
      if (page === 0x01 && page1OperatingTime === null) {
        page1OperatingTime = server.hrmOperatingTime;
      }
      return {page, toggle: Boolean(latest[1] & 0x80), message: latest};
    };
    const pages = [];
    pages.push(tick());
    let message = pages[0].message;
    t.equal(message.length, 9, 'channel byte plus 8-byte page');
    t.equal(message[0], 3, 'broadcast on HRM channel');
    t.equal(message[1], 0x00, 'HRM data page 0');
    t.deepEqual([message[2], message[3], message[4]], [0xff, 0xff, 0xff],
      'page 0 reserved bytes are 0xFF, not operating time');
    t.equal(message[5] | (message[6] << 8), 0, 'beat event time stays at the last beat (none yet)');
    t.equal(message[7], 0, 'no beat yet after one tick');
    t.equal(message[8], 150, 'computed heart rate');
    pages.push(tick());
    message = pages[1].message;
    const firstBeatTicks = message[5] | (message[6] << 8);
    t.ok(Math.abs(firstBeatTicks - Math.round(0.4 * 1024)) <= 2,
      'first beat event time is stamped at the interpolated beat (~0.4s)');
    t.equal(message[7], 1, 'beat count increments when accumulated beats reach 1');
    pages.push(tick());
    message = pages[2].message;
    t.equal(message[5] | (message[6] << 8), firstBeatTicks,
      'event time does not advance between beat events');
    for (let i = 3; i < 10; i++) {
      pages.push(tick());
    }
    message = pages[9].message;
    t.equal(server.hrmOperatingTime, 1, 'operating time advances in 2 second units');
    t.equal(message[1] & 0x7f, 0x00, 'tick 10 is still page 0');
    t.deepEqual([message[2], message[3], message[4]], [0xff, 0xff, 0xff],
      'operating time is not placed on page 0');
    t.equal(message[7], 6, 'beat count continues accumulating');

    for (let i = 10; i < 204; i++) {
      pages.push(tick());
    }
    t.equal(server.hrmPageCount, 204, '204 HRM broadcasts sent');
    const expectedPages = pages.map((_, index) => {
      if (index >= 64 && index < 68) return 1;
      if (index >= 132 && index < 136) return 2;
      if (index >= 200 && index < 204) return 3;
      return 0;
    });
    t.deepEqual(pages.map(p => p.page), expectedPages,
      '64 page-0 messages are followed by four background pages rotating 1 -> 2 -> 3');
    t.equal(pages[63].page, 0, 'the 64th message is still page 0');
    t.deepEqual(pages.slice(64, 68).map(p => p.page), [1, 1, 1, 1],
      'page 1 is transmitted for four consecutive background ticks after 64 page-0 messages');
    t.equal(pages[68].page, 0, 'page 0 resumes after the four page-1 ticks');
    t.deepEqual(pages.slice(132, 136).map(p => p.page), [2, 2, 2, 2],
      'page 2 is transmitted for four consecutive background ticks in the second cycle');
    t.deepEqual(pages.slice(200, 204).map(p => p.page), [3, 3, 3, 3],
      'page 3 is transmitted for four consecutive background ticks in the third cycle');
    const expectedToggles = pages.map((_, index) => Math.floor((index % 8) / 4) === 1);
    t.deepEqual(pages.map(p => p.toggle), expectedToggles,
      'toggle bit flips every four messages across the whole run, including background runs');
    t.ok(pages.every(p => p.message[8] === 150), 'heart rate is carried on every page');
    const page1 = pages[64].message;
    t.deepEqual([page1[2], page1[3], page1[4]],
      [page1OperatingTime & 0xff, (page1OperatingTime >> 8) & 0xff, (page1OperatingTime >> 16) & 0xff],
      'page 1 bytes 1-3 carry the 24-bit operating time');
    t.equal(page1[8], 150, 'page 1 still carries heart rate');
  } finally {
    tracker.restore();
  }
  t.end();
});

test('AntServer HRM manufacturer and product pages use configured identity', t => {
  const tracker = trackAntMessages();
  try {
    const stick = fakeStick();
    const server = new AntServer(stick, {
      hwVersion: 2,
      manufacturerId: 0x1234,
      modelNumber: 0x5678,
      swRevSup: 5,
      swRevMain: 3,
      serialNumber: 0x01020304,
    });
    server.updateHeartRate(150);
    for (let i = 0; i < 204; i++) {
      server.onHrmInterval();
    }
    const page2 = stick.writes[132];
    const page3 = stick.writes[200];
    t.deepEqual([page2[1] & 0x7f, page2[2], page2[3], page2[4]],
      [0x02, 0x34, 0x04, 0x03],
      'page 2 carries configured manufacturer ID and serial number');
    t.equal(page2[8], 150, 'page 2 carries heart rate');
    t.deepEqual([page3[1] & 0x7f, page3[2], page3[3], page3[4]],
      [0x03, 2, 3, 0x78],
      'page 3 carries configured hardware, software and model');
    t.equal(page3[8], 150, 'page 3 carries heart rate');
  } finally {
    tracker.restore();
  }
  t.end();
});

test('AntServer FE-C alternates data pages and sends identity pages occasionally', t => {
  const tracker = trackAntMessages();
  try {
    const stick = fakeStick();
    const server = new AntServer(stick);
    server.updateMeasurement({power: 250, cadence: 90, speed: 10, distanceMeters: 1234, elapsedSeconds: 12});
    server.updateHeartRate(150);
    server.onFecInterval();
    let message = stick.writes[stick.writes.length - 1];
    t.equal(message.length, 9, 'channel byte plus 8-byte page');
    t.equal(message[0], 6, 'broadcast on FE-C channel');
    t.equal(message[1], 0x19, 'first tick is Specific Trainer Data');
    t.equal(message[2], 0, 'first trainer event count is 0');
    t.equal(message[3], 90, 'cadence broadcast');
    t.deepEqual([message[6], message[7]], [0xfa, 0x00], 'instantaneous power little-endian');
    t.equal(message[8], 0x30, 'trainer page flags: no target, FE state In Use');

    server.onFecInterval();
    message = stick.writes[stick.writes.length - 1];
    t.equal(message[1], 0x10, 'second tick is General FE Data');
    t.equal(message[2], 0x19, 'equipment type is trainer 25 with reserved bits clear');
    t.equal(message[3], 48, 'elapsed time in 1/4 s units');
    t.equal(message[4], 0xd2, 'distance in metres');
    t.equal(message[5] | (message[6] << 8), 10000, 'speed in mm/s little-endian');
    t.equal(message[7], 150, 'heart rate byte');
    t.equal(message[8], 0x3d, 'capability state with HR source ANT+');

    for (let i = 2; i < 128; i++) {
      server.onFecInterval();
    }
    const pages = stick.writes.map(write => write[1]);
    const countPage = (page) => pages.filter(p => p === page).length;
    t.equal(pages.length, 128, 'one FE-C broadcast per tick');
    t.equal(countPage(0x10), 62, 'general FE page broadcasts');
    t.equal(countPage(0x19), 64, 'trainer FE page broadcasts');
    t.equal(countPage(0x50), 1, 'manufacturer identity page sent once');
    t.equal(countPage(0x51), 1, 'product identity page sent once');
    t.deepEqual([...stick.writes[63]], [6, ...buildFecIdentityPage({page: 0x50})], '64th tick is page 0x50');
    t.deepEqual([...stick.writes[127]], [6, ...buildFecIdentityPage({page: 0x51})], '128th tick is page 0x51');
    t.equal(server.fecEventCount, 64, 'event count tracks trainer pages');
    t.equal(stick.writes[2][2], 1, 'second trainer page uses event count 1');
  } finally {
    tracker.restore();
  }
  t.end();
});

test('AntServer FE-C page 0x19 accumulated power advances once per event count', t => {
  const tracker = trackAntMessages();
  try {
    const stick = fakeStick();
    const server = new AntServer(stick);
    server.updateMeasurement({power: 250, cadence: 90, speed: 10});
    const trainerPages = [];
    for (let i = 0; i < 40; i++) {
      server.onBroadcastInterval();
      server.onFecInterval();
      const latest = stick.writes[stick.writes.length - 1];
      if (latest[1] === 0x19) {
        trainerPages.push(latest);
      }
    }
    t.ok(trainerPages.length >= 10, 'collected multiple trainer pages');
    let previousEventCount = null;
    let previousAccumulated = null;
    let ratios = [];
    for (const page of trainerPages) {
      const eventCount = page[2];
      const accumulated = page[4] | (page[5] << 8);
      if (previousEventCount !== null) {
        const eventDelta = (eventCount - previousEventCount) & 0xff;
        const accumulatedDelta = (accumulated - previousAccumulated) & 0xffff;
        t.equal(eventDelta, 1, 'event count advances by one per trainer page');
        t.equal(accumulatedDelta, 250, 'accumulated power advances by one power sample per event');
        ratios.push(accumulatedDelta / eventDelta);
      }
      previousEventCount = eventCount;
      previousAccumulated = accumulated;
    }
    const average = ratios.reduce((sum, value) => sum + value, 0) / ratios.length;
    t.equal(average, 250, 'ranked power (accumulated delta / event delta) equals instantaneous power, not 4x/2x');
    t.equal(server.fecAccumulatedPower, trainerPages.length * 250, 'FE-C accumulation is independent of the power channel ticks');
    t.notEqual(server.fecAccumulatedPower, server.accumulatedPower, 'FE-C accumulated power is not driven by the 4 Hz power profile counter');
  } finally {
    tracker.restore();
  }
  t.end();
});

test('AntServer power channel interleaves common pages and advances counters only on power pages', t => {
  const tracker = trackAntMessages();
  try {
    const stick = fakeStick();
    const server = new AntServer(stick);
    server.updateMeasurement({power: 200, cadence: 90});
    for (let i = 0; i < 200; i++) {
      server.onBroadcastInterval();
    }
    t.equal(stick.writes.length, 200, 'one power broadcast per tick');
    t.deepEqual(
      [...stick.writes[0]],
      [1, ...buildPowerPage({eventCount: 0, cadence: 90, accumulatedPower: 200, power: 200})],
      'normal power page layout with channel byte',
    );
    const pages = stick.writes.map(write => write[1]);
    const countPage = (page) => pages.filter(p => p === page).length;
    t.equal(countPage(0x10), 196, 'normal power pages across two cycles');
    t.equal(countPage(0x50), 2, 'two manufacturer pages');
    t.equal(countPage(0x51), 2, 'two product pages');
    t.equal(pages[98], 0x50, '99th broadcast is page 0x50');
    t.equal(pages[99], 0x51, '100th broadcast is page 0x51');
    t.equal(pages[198], 0x50, '199th broadcast is page 0x50');
    t.equal(pages[199], 0x51, '200th broadcast is page 0x51');
    t.deepEqual([...stick.writes[98]], [1, ...buildPowerCommonPage({page: 0x50})], '99th tick payload');
    t.deepEqual([...stick.writes[99]], [1, ...buildPowerCommonPage({page: 0x51})], '100th tick payload');
    const powerPages = stick.writes.filter(write => write[1] === 0x10);
    let previousEventCount = null;
    for (const write of powerPages) {
      const eventCount = write[2];
      if (previousEventCount !== null) {
        t.equal((eventCount - previousEventCount) & 0xff, 1,
          'event count advances by exactly one between consecutive power pages, including across common pages');
      }
      previousEventCount = eventCount;
    }
    t.equal(server.accumulatedPower, (200 * 196) & 0xffff,
      'accumulated power advances only on the 196 power pages, not common-page ticks');
  } finally {
    tracker.restore();
  }
  t.end();
});

test('AntServer speed/cadence tick broadcasts combined and split profiles', t => {
  const tracker = trackAntMessages();
  try {
    const stick = fakeStick();
    const server = new AntServer(stick);
    server.updateMeasurement({
      power: 100,
      cadence: 90,
      crank: {revolutions: 5, timestamp: 1},
      wheel: {revolutions: 12, timestamp: 1.5},
    });
    server.onSpeedCadenceInterval();
    t.equal(stick.writes.length, 3, 'combined plus split speed and cadence pages');
    const combined = stick.writes[0];
    t.equal(combined.length, 9, 'combined page has channel plus 8 bytes');
    t.equal(combined[0], 2, 'combined broadcast on channel 2');
    t.deepEqual([...combined], [
      2,
      0x00, 0x04, // crank event time 1024 (1/1024 s ticks) little-endian
      0x05, 0x00, // crank revolutions 5
      0x00, 0x06, // wheel event time 1536
      0x0c, 0x00, // wheel revolutions 12
    ], 'combined speed/cadence page carries four little-endian 16-bit fields');
    t.deepEqual([...stick.writes[1]], [4, ...buildSplitSpeedPage({wheelEventTime: 1536, wheelRevolutions: 12})], 'dedicated speed page');
    t.deepEqual([...stick.writes[2]], [5, ...buildSplitCadencePage({crankEventTime: 1024, crankRevolutions: 5})], 'dedicated cadence page');

    const disabledStick = fakeStick();
    const disabled = new AntServer(disabledStick, {splitSpeedCadenceEnabled: false});
    disabled.onSpeedCadenceInterval();
    t.equal(disabledStick.writes.length, 1, 'split pages omitted when disabled');
    t.equal(disabledStick.writes[0][0], 2, 'combined page still broadcast');
  } finally {
    tracker.restore();
  }
  t.end();
});
