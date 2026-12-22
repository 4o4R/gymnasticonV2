import test from '../support/tape.js';
import {
  FTMS_SERVICE_UUID,
  INDOOR_BIKE_DATA_UUID,
  parseIndoorBikeData,
  IndoorBikeDataAssembler
} from '../../bikes/ftms-indoor-bike.js';

/**
 * Encode an Indoor Bike Data frame: the 16-bit flag word followed by the
 * payload bytes the caller lists (already in flag order).
 */
function frame(flags, ...fields) {
  const header = Buffer.alloc(2);
  header.writeUInt16LE(flags, 0);
  return Buffer.concat([header, ...fields].map(part => Buffer.isBuffer(part) ? part : Buffer.from(part)));
}

function u16(value) {
  const buf = Buffer.alloc(2);
  buf.writeUInt16LE(value, 0);
  return buf;
}

function u24(value) {
  const buf = Buffer.alloc(3);
  buf.writeUIntLE(value, 0, 3);
  return buf;
}

function s16(value) {
  const buf = Buffer.alloc(2);
  buf.writeInt16LE(value, 0);
  return buf;
}

test('ftms-indoor-bike exports the service and characteristic UUIDs used by these consoles', t => {
  t.equal(FTMS_SERVICE_UUID, '1826', 'Fitness Machine Service');
  t.equal(INDOOR_BIKE_DATA_UUID, '2ad2', 'Indoor Bike Data characteristic');
  t.end();
});

test('parseIndoorBikeData() decodes the IC4 console frame', t => {
  const parsed = parseIndoorBikeData(Buffer.from('4402da020201220100', 'hex'));
  t.equal(parsed.power, 290, 'power (watts)');
  t.equal(parsed.cadence, 129, 'cadence (rpm)');
  t.ok(Math.abs(parsed.speed - (730 / 100) * (1000 / 3600)) < 1e-9, 'speed converted from 0.01 km/h to m/s');
  t.end();
});

test('parseIndoorBikeData() walks the optional fields that precede cadence and power', t => {
  // flags 0x004e = average speed (bit1), instantaneous cadence (bit2),
  // average cadence (bit3) and instantaneous power (bit6); bit 0 is clear so
  // instantaneous speed is present first.
  const data = frame(0x004e, u16(300), u16(400), u16(150), u16(200), u16(500));
  const parsed = parseIndoorBikeData(data);
  t.equal(parsed.cadence, 75, 'cadence read after the two speed fields');
  t.equal(parsed.power, 500, 'power read after the average cadence field');
  t.ok(Math.abs(parsed.speed - (300 / 100) * (1000 / 3600)) < 1e-9, 'instantaneous speed is the first field');
  t.end();
});

test('parseIndoorBikeData() walks the 3-byte total distance and the resistance level', t => {
  // flags 0x0075 = no speed (bit0 set), cadence (bit2), distance (bit4),
  // resistance level (bit5), power (bit6).
  const data = frame(0x0075, u16(100), u24(1000), u16(20), u16(400));
  const parsed = parseIndoorBikeData(data);
  t.equal(parsed.cadence, 50, 'cadence read after nothing but the flag word');
  t.equal(parsed.power, 400, 'power read after distance + resistance');
  t.equal(parsed.resistance, 20, 'resistance is available to the power estimator');
  t.equal(parsed.speed, undefined, 'bit0 set means speed is absent');
  t.end();
});

test('parseIndoorBikeData() omits speed when flag bit 0 reports it absent', t => {
  // flags 0x0045 = no instantaneous speed (bit0 set), cadence, power.
  const parsed = parseIndoorBikeData(frame(0x0045, u16(150), u16(500)));
  t.equal(parsed.cadence, 75, 'cadence decoded');
  t.equal(parsed.power, 500, 'power decoded');
  t.notOk('speed' in parsed, 'speed key is absent rather than zero');
  t.end();
});

test('parseIndoorBikeData() returns nothing but the fields the flags declare', t => {
  // flags 0x0001 = bit0 set (speed absent) and no other field: an empty-but-valid frame.
  const parsed = parseIndoorBikeData(frame(0x0001));
  t.deepEqual(parsed, {}, 'no optional field is invented');
  t.end();
});

test('parseIndoorBikeData() decodes all post-power tail fields', t => {
  const data = frame(
    0x7ffe,
    u16(1800), u16(1700), u16(160), u16(150), u24(1234), u16(10),
    s16(200), s16(190),
    u16(500), u16(600), Buffer.from([12]), Buffer.from([145]), Buffer.from([85]),
    u16(3600), u16(600)
  );
  const parsed = parseIndoorBikeData(data);
  t.equal(parsed.power, 200, 'instantaneous power');
  t.equal(parsed.cadence, 80, 'instantaneous cadence');
  t.equal(parsed.totalEnergy, 500, 'total energy');
  t.equal(parsed.energyPerHour, 600, 'energy per hour');
  t.equal(parsed.energyPerMinute, 12, 'energy per minute');
  t.equal(parsed.heartRate, 145, 'heart rate');
  t.equal(parsed.metabolicEquivalent, 8.5, 'metabolic equivalent in 0.1 units');
  t.equal(parsed.elapsedSeconds, 3600, 'elapsed time');
  t.equal(parsed.remainingSeconds, 600, 'remaining time');
  t.end();
});

test('parseIndoorBikeData() tolerates a truncated tail after average power', t => {
  // flags 0x0b45 = speed absent (bit0), cadence (bit2), power (bit6),
  // total energy (bit8), energy per hour (bit9), heart rate (bit11).
  const full = frame(0x0b45, u16(150), s16(200), u16(500), u16(600), Buffer.from([140]));
  const parsed = parseIndoorBikeData(full.subarray(0, 9));
  t.equal(parsed.cadence, 75, 'cadence preserved');
  t.equal(parsed.power, 200, 'power preserved');
  t.equal(parsed.totalEnergy, 500, 'complete tail field decoded before the truncation');
  t.equal(parsed.energyPerHour, undefined, 'truncated tail field is omitted');
  t.equal(parsed.heartRate, undefined, 'later tail fields are omitted');
  t.end();
});

test('parseIndoorBikeData() keeps strict validation through average power', t => {
  // flags 0x01c5 = speed absent, cadence, power, average power, total energy.
  // A frame truncated in average power still throws even though tail fields follow.
  t.throws(
    () => parseIndoorBikeData(frame(0x01c5, u16(150), s16(200))),
    /unable to parse message/,
    'average power truncation remains fatal'
  );
  t.end();
});

test('parseIndoorBikeData() reads power as a signed 16-bit value', t => {
  const high = parseIndoorBikeData(frame(0x0041, u16(2000)));
  t.equal(high.power, 2000, 'power above 255 uses both bytes');

  // FTMS defines instantaneous power as sint16, so regenerative braking is negative.
  const negative = parseIndoorBikeData(frame(0x0041, s16(-20)));
  t.equal(negative.power, -20, 'negative power survives the decode');
  t.end();
});

test('parseIndoorBikeData() rejects frames truncated inside a declared field', t => {
  t.throws(() => parseIndoorBikeData(frame(0x0045, u16(150))), /^Error: unable to parse message$/, 'power is missing');
  t.throws(() => parseIndoorBikeData(frame(0x0045, Buffer.from([0x96]))), /^Error: unable to parse message$/, 'cadence is half present');
  t.throws(() => parseIndoorBikeData(frame(0x0075, u16(100), u24(1000), u16(20))), /^Error: unable to parse message$/, 'power missing after the resistance field');
  t.end();
});

test('parseIndoorBikeData() walks average power (bit 7) and rejects a frame truncated there', t => {
  // flags 0x00c5 = no speed, cadence, instantaneous power, average power.
  const complete = parseIndoorBikeData(frame(0x00c5, u16(100), u16(400), u16(380)));
  t.equal(complete.cadence, 50, 'cadence decoded');
  t.equal(complete.power, 400, 'instantaneous power decoded');

  t.throws(
    () => parseIndoorBikeData(frame(0x00c5, u16(100), u16(400))),
    /unable to parse message/,
    'a declared average power field that never arrived is a truncation, not a valid frame'
  );
  t.end();
});

test('parseIndoorBikeData() rejects values that are not an Indoor Bike Data frame', t => {
  t.throws(() => parseIndoorBikeData(undefined), /unable to parse message/, 'no buffer');
  t.throws(() => parseIndoorBikeData(null), /unable to parse message/, 'null');
  t.throws(() => parseIndoorBikeData(Buffer.alloc(0)), /unable to parse message/, 'no flag word');
  t.throws(() => parseIndoorBikeData(Buffer.alloc(1)), /unable to parse message/, 'half a flag word');
  t.throws(() => parseIndoorBikeData([0x45, 0x00]), /unable to parse message/, 'plain array instead of a buffer');
  t.throws(() => parseIndoorBikeData('4500'), /unable to parse message/, 'string instead of a buffer');
  t.end();
});

test('IndoorBikeDataAssembler emits every bit-0-set frame immediately', t => {
  const assembler = new IndoorBikeDataAssembler();
  t.deepEqual(assembler.push(frame(0x0045, u16(160), s16(200))), {
    cadence: 80, power: 200,
  }, 'speed-absent frame emits cadence/power immediately');
  t.deepEqual(assembler.push(frame(0x0021, s16(70))), {
    resistance: 70,
  }, 'another bit-0-set frame emits its own fields');
  t.deepEqual(assembler.push(frame(0x0000, u16(3600))), {
    speed: 10,
  }, 'a frame with speed emits independently too');
  t.end();
});

test('IndoorBikeDataAssembler does not merge fields across consecutive bit-0-set notifications', t => {
  const assembler = new IndoorBikeDataAssembler();
  t.deepEqual(assembler.push(frame(0x0045, u16(150), s16(100))), {
    cadence: 75, power: 100,
  }, 'first frame emits');
  t.deepEqual(assembler.push(frame(0x0005, u16(180))), {
    cadence: 90,
  }, 'second frame omits power instead of inheriting it');
  t.deepEqual(assembler.push(frame(0x0041, s16(120))), {
    power: 120,
  }, 'third frame omits cadence instead of inheriting it');
  t.end();
});

test('IndoorBikeDataAssembler keeps reset()/constructor API and rejects each malformed record independently', t => {
  const assembler = new IndoorBikeDataAssembler({now: () => 0, timeoutMs: 1});
  t.throws(() => assembler.push(frame(0x0045)), /unable to parse message/, 'malformed record rejects safely');
  assembler.reset();
  t.deepEqual(assembler.push(frame(0x0000, u16(1800))), {speed: 5}, 'valid record after reset emits normally');
  t.end();
});
