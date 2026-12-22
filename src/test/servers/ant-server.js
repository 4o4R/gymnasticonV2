import test from '../support/tape.js';
import {loadDependency, toDefaultExport} from '../../util/optional-deps.js';
import {
  AntServer,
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
    return {name, args};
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
  t.equal(new AntServer(stick, {deviceId: 0xffff}).speedCadenceDeviceId, 1, 'wrapped id skips wildcard 0');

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

test('AntServer wraps device ids and never uses wildcard 0', t => {
  const server = new AntServer(fakeStick(), {deviceId: 0xfffd});
  t.equal(server.speedCadenceDeviceId, 0xfffe, 'combined wraps normally');
  t.equal(server.hrDeviceId, 0xffff, 'HRM wraps normally');
  t.equal(server.speedDeviceId, 1, 'Bike Speed skips 0 after wrapping');
  t.equal(server.cadenceDeviceId, 1, 'Bike Cadence wraps through 0 to 1');
  t.equal(server.fecDeviceId, 2, 'FE-C continues after the wrapped wildcard');
  t.equal(server.heartRateDeviceId, 0xffff, 'heartRateDeviceId reflects wrapped HRM id');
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
  t.deepEqual(buildPowerPage({cadence: 300}), [0x10, 0, 0xff, 0xff, 0, 0, 0, 0], 'cadence clamps to 255');
  t.equal(buildPowerPage({cadence: NaN})[3], 0, 'non-finite cadence falls back to 0');
  t.deepEqual(buildPowerPage({power: 0xffff}).slice(6), [0xff, 0xff], 'power little-endian bytes');
  t.end();
});

test('buildHrmPage encodes page 0 with event time, beat count, and heart rate', t => {
  const page = buildHrmPage({operatingTime: 0x123456, beatEventTime: 0xabcd, beatCount: 0x1ff, heartRate: 150});
  t.equal(page.length, 8, 'HRM page is 8 bytes');
  t.deepEqual(page, [0x00, 0x56, 0x34, 0x12, 0xcd, 0xab, 0xff, 150], 'HRM page fields encoded correctly');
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
  t.deepEqual(page, [0x10, 0x39, 0x31, 0xd2, 0x8b, 0x27, 0x96, 0x3d], 'general FE page fields encoded correctly');
  t.deepEqual(
    buildFeGeneralPage({}),
    [0x10, 0x39, 0x00, 0x00, 0x00, 0x00, 0xff, 0x3c],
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
  t.deepEqual(page, [0x19, 0x07, 91, 0x34, 0x12, 0xfa, 0x00, 0x33], 'trainer page fields encoded correctly');
  t.deepEqual(
    buildFeTrainerPage({cadence: NaN, power: 5000, status: 0}),
    [0x19, 0, 0xff, 0, 0, 0xff, 0x0f, 0x33],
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

test('AntServer HRM broadcasts advance event time, beats, and operating time', t => {
  const tracker = trackAntMessages();
  try {
    const stick = fakeStick();
    const server = new AntServer(stick);
    server.updateHeartRate(150);
    server.onHrmInterval();
    let message = stick.writes[stick.writes.length - 1];
    t.equal(message.length, 9, 'channel byte plus 8-byte page');
    t.equal(message[0], 3, 'broadcast on HRM channel');
    t.equal(message[1], 0x00, 'HRM data page 0');
    t.equal(message[5] | (message[6] << 8), 0, 'beat event time stays at the last beat (none yet)');
    t.equal(message[7], 0, 'no beat yet after one tick');
    t.equal(message[8], 150, 'computed heart rate');
    server.onHrmInterval();
    message = stick.writes[stick.writes.length - 1];
    const firstBeatTicks = message[5] | (message[6] << 8);
    t.ok(Math.abs(firstBeatTicks - Math.round(0.4 * 1024)) <= 2,
      'first beat event time is stamped at the interpolated beat (~0.4s)');
    t.equal(message[7], 1, 'beat count increments when accumulated beats reach 1');
    server.onHrmInterval();
    message = stick.writes[stick.writes.length - 1];
    t.equal(message[5] | (message[6] << 8), firstBeatTicks,
      'event time does not advance between beat events');
    for (let i = 0; i < 7; i++) {
      server.onHrmInterval();
    }
    message = stick.writes[stick.writes.length - 1];
    t.equal(server.hrmOperatingTime, 1, 'operating time advances in 2 second units');
    t.equal(message[2], 1, 'operating time low byte broadcast');
    t.equal(message[7], 6, 'beat count continues accumulating');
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
    t.equal(message[8], 0x33, 'trainer page flags');

    server.onFecInterval();
    message = stick.writes[stick.writes.length - 1];
    t.equal(message[1], 0x10, 'second tick is General FE Data');
    t.equal(message[2], 0x39, 'trainer equipment type with virtual speed flag');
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

test('AntServer power channel sends common pages on every 65th and 130th broadcast', t => {
  const tracker = trackAntMessages();
  try {
    const stick = fakeStick();
    const server = new AntServer(stick);
    server.updateMeasurement({power: 200, cadence: 90});
    for (let i = 0; i < 130; i++) {
      server.onBroadcastInterval();
    }
    t.equal(stick.writes.length, 130, 'one power broadcast per tick');
    t.deepEqual(
      [...stick.writes[0]],
      [1, ...buildPowerPage({eventCount: 0, cadence: 90, accumulatedPower: 200, power: 200})],
      'normal power page layout with channel byte',
    );
    const pages = stick.writes.map(write => write[1]);
    const countPage = (page) => pages.filter(p => p === page).length;
    t.equal(countPage(0x10), 128, 'normal power pages');
    t.equal(countPage(0x50), 1, 'one manufacturer page');
    t.equal(countPage(0x51), 1, 'one product page');
    t.equal(pages[64], 0x50, '65th broadcast is page 0x50');
    t.equal(pages[129], 0x51, '130th broadcast is page 0x51');
    t.deepEqual([...stick.writes[64]], [1, ...buildPowerCommonPage({page: 0x50})], '65th tick payload');
    t.equal(server.accumulatedPower, (200 * 130) & 0xffff, 'accumulated power still updates on common-page ticks');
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
