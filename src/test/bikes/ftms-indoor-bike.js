import test from '../support/tape.js';
import {
  FTMS_SERVICE_UUID,
  INDOOR_BIKE_DATA_UUID,
  IBD_FLAG_MORE_DATA,
  parseIndoorBikeData,
  parseIndoorBikeDataDetailed,
  IndoorBikeDataAssembler
} from '../../bikes/ftms-indoor-bike.js';

/**
 * Encode an Indoor Bike Data frame: the 16-bit flag word followed by the
 * payload bytes the caller lists (already in FTMS bit order).
 */
function frame(flags, ...fields) {
  const header = Buffer.alloc(2);
  header.writeUInt16LE(flags, 0);
  return Buffer.concat([header, ...fields].map(part => Buffer.isBuffer(part) ? part : Buffer.from(part)));
}

function u8(value) {
  return Buffer.from([value]);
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

// Flag bits from Bluetooth SIG Fitness Machine Service 1.0, section 4.9.1
// "Indoor Bike Data" (Flags field, Table 4.10).
const FLAG_AVERAGE_SPEED = 0x0002; // uint16, 0.01 km/h
const FLAG_INSTANTANEOUS_CADENCE = 0x0004; // uint16, 0.5 rpm
const FLAG_AVERAGE_CADENCE = 0x0008; // uint16, 0.5 rpm
const FLAG_TOTAL_DISTANCE = 0x0010; // uint24, 1 m
const FLAG_RESISTANCE_LEVEL = 0x0020; // sint16
const FLAG_INSTANTANEOUS_POWER = 0x0040; // sint16, 1 W
const FLAG_AVERAGE_POWER = 0x0080; // sint16, 1 W
const FLAG_EXPENDED_ENERGY = 0x0100; // Total Energy u16 + Energy Per Hour u16 + Energy Per Minute u8
const FLAG_HEART_RATE = 0x0200; // uint8, 1 bpm
const FLAG_METABOLIC_EQUIVALENT = 0x0400; // uint8, 0.1
const FLAG_ELAPSED_TIME = 0x0800; // uint16, 1 s
const FLAG_REMAINING_TIME = 0x1000; // uint16, 1 s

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
  // flags 0x0244 sets bit 9 (Heart Rate per FTMS 4.9.1); the trailing 0x00 is HR 0.
  t.equal(parsed.heartRate, 0, 'bit 9 now decodes the trailing heart-rate byte');
  t.end();
});

test('parseIndoorBikeData() walks the optional fields that precede cadence and power', t => {
  // flags 0x004e = average speed (bit1), instantaneous cadence (bit2),
  // average cadence (bit3) and instantaneous power (bit6); bit 0 is clear so
  // instantaneous speed is present first.
  const data = frame(0x004e, u16(300), u16(400), u16(150), u16(200), s16(500));
  const parsed = parseIndoorBikeData(data);
  t.equal(parsed.cadence, 75, 'cadence read after the two speed fields');
  t.equal(parsed.power, 500, 'power read after the average cadence field');
  t.ok(Math.abs(parsed.speed - (300 / 100) * (1000 / 3600)) < 1e-9, 'instantaneous speed is the first field');
  t.end();
});

test('parseIndoorBikeData() walks the 3-byte total distance and the resistance level', t => {
  // flags 0x0075 = no speed (bit0 set), cadence (bit2), distance (bit4),
  // resistance level (bit5), power (bit6).
  const data = frame(0x0075, u16(100), u24(1000), u16(20), s16(400));
  const parsed = parseIndoorBikeData(data);
  t.equal(parsed.cadence, 50, 'cadence read after nothing but the flag word');
  t.equal(parsed.power, 400, 'power read after distance + resistance');
  t.equal(parsed.resistance, 20, 'resistance is available to the power estimator');
  t.equal(parsed.speed, undefined, 'bit0 set means speed is absent');
  t.end();
});

test('parseIndoorBikeData() omits speed when flag bit 0 reports it absent', t => {
  // flags 0x0045 = no instantaneous speed (bit0 set), cadence, power.
  const parsed = parseIndoorBikeData(frame(0x0045, u16(150), s16(500)));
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

test('parseIndoorBikeData() decodes every spec field in bit order and consumes every byte', t => {
  // Spec-derived fixture (FTMS 1.0 section 4.9.1, Table 4.10): bits 1..12 set,
  // bit 0 clear so Instantaneous Speed is present. Payload is exactly 28 bytes
  // (30 with the flags) in ascending bit order.
  const flags = FLAG_AVERAGE_SPEED
    | FLAG_INSTANTANEOUS_CADENCE
    | FLAG_AVERAGE_CADENCE
    | FLAG_TOTAL_DISTANCE
    | FLAG_RESISTANCE_LEVEL
    | FLAG_INSTANTANEOUS_POWER
    | FLAG_AVERAGE_POWER
    | FLAG_EXPENDED_ENERGY
    | FLAG_HEART_RATE
    | FLAG_METABOLIC_EQUIVALENT
    | FLAG_ELAPSED_TIME
    | FLAG_REMAINING_TIME;
  const data = frame(
    flags,
    u16(1940), // instantaneous speed: 19.40 km/h
    u16(1800), // average speed: 18.00 km/h
    u16(104), // instantaneous cadence: 52 rpm
    u16(160), // average cadence: 80 rpm
    u24(123456), // total distance: 123456 m
    s16(42), // resistance level
    s16(200), // instantaneous power: 200 W
    s16(-20), // average power: -20 W (sint16)
    u16(500), u16(600), u8(12), // expended energy group: TE, EPH, EPM
    u8(142), // heart rate: 142 bpm
    u8(85), // metabolic equivalent: 8.5
    u16(1234), // elapsed time: 1234 s
    u16(600) // remaining time: 600 s
  );
  const detailed = parseIndoorBikeDataDetailed(data);
  const parsed = detailed.fields;
  t.ok(Math.abs(parsed.speed - (1940 / 100) * (1000 / 3600)) < 1e-9, 'instantaneous speed');
  t.equal(parsed.cadence, 52, 'instantaneous cadence');
  t.equal(parsed.resistance, 42, 'resistance level');
  t.equal(parsed.power, 200, 'instantaneous power');
  t.equal(parsed.totalEnergy, 500, 'total energy from the bit 8 group');
  t.equal(parsed.energyPerHour, 600, 'energy per hour from the bit 8 group');
  t.equal(parsed.energyPerMinute, 12, 'energy per minute from the bit 8 group');
  t.equal(parsed.heartRate, 142, 'heart rate from bit 9');
  t.equal(parsed.metabolicEquivalent, 8.5, 'metabolic equivalent from bit 10 in 0.1 units');
  t.equal(parsed.elapsedSeconds, 1234, 'elapsed time from bit 11');
  t.equal(parsed.remainingSeconds, 600, 'remaining time from bit 12');
  t.equal(detailed.bytesConsumed, data.length, 'all bytes consumed');
  t.equal(detailed.remainingBytes, 0, 'no trailing bytes remain');
  t.equal(detailed.truncated, false, 'frame is complete');
  t.end();
});

test('parseIndoorBikeData() decodes elapsed time (bit 11) as elapsed, never as heart rate', t => {
  // Regression for the wrong bit map: bit 11 is Elapsed Time (u16), not Heart
  // Rate. With elapsed=1234 s the low byte is 0xD2 (210), which the old parser
  // rebroadcast as a 210 bpm heart rate.
  const elapsedOnly = frame(IBD_FLAG_MORE_DATA | FLAG_ELAPSED_TIME, u16(1234));
  const parsedElapsed = parseIndoorBikeData(elapsedOnly);
  t.equal(parsedElapsed.elapsedSeconds, 1234, 'elapsed time decoded from bit 11');
  t.equal(parsedElapsed.heartRate, undefined, 'elapsed time is not mistaken for heart rate');
  t.notEqual(parsedElapsed.heartRate, 210, 'the 0xD2 elapsed byte never becomes HR 210');

  // A real heart rate (bit 9) alongside elapsed time is decoded and preserved.
  const withHeartRate = frame(
    IBD_FLAG_MORE_DATA | FLAG_HEART_RATE | FLAG_ELAPSED_TIME,
    u8(142),
    u16(1234)
  );
  const parsedBoth = parseIndoorBikeData(withHeartRate);
  t.equal(parsedBoth.heartRate, 142, 'heart rate 142 decoded from bit 9');
  t.equal(parsedBoth.elapsedSeconds, 1234, 'elapsed time still decoded from bit 11');
  t.end();
});

test('parseIndoorBikeData() treats bit 8 as the three-field Expended Energy group', t => {
  const flags = IBD_FLAG_MORE_DATA | FLAG_EXPENDED_ENERGY;
  const data = frame(flags, u16(100), u16(250), u8(4));
  const detailed = parseIndoorBikeDataDetailed(data);
  t.equal(detailed.fields.totalEnergy, 100, 'total energy');
  t.equal(detailed.fields.energyPerHour, 250, 'energy per hour');
  t.equal(detailed.fields.energyPerMinute, 4, 'energy per minute');
  t.equal(detailed.bytesConsumed, data.length, 'all five group bytes consumed');
  t.equal(detailed.remainingBytes, 0, 'no trailing bytes remain');

  // Truncation inside the group must not decode a later bit-9 Heart Rate from
  // the shifted bytes.
  const truncated = frame(flags | FLAG_HEART_RATE, u16(100), u8(142));
  const partial = parseIndoorBikeDataDetailed(truncated);
  t.equal(partial.fields.totalEnergy, 100, 'complete group field before the cut is kept');
  t.equal(partial.fields.energyPerHour, undefined, 'truncated group field is omitted');
  t.equal(partial.fields.heartRate, undefined, 'later heart-rate field is not shifted into the cut');
  t.equal(partial.truncated, true, 'reports that the tail was truncated');
  t.equal(partial.bytesConsumed, 4, 'stops at the last complete field');
  t.equal(partial.remainingBytes, truncated.length - 4, 'remaining bytes are accounted for');
  t.end();
});

test('parseIndoorBikeData() tolerates a truncated tail after average power', t => {
  // flags 0x0345 = speed absent (bit0), cadence (bit2), power (bit6),
  // expended energy (bit8), heart rate (bit9).
  const full = frame(0x0345, u16(150), s16(200), u16(500), u16(600), u8(12), u8(140));
  const parsed = parseIndoorBikeData(full.subarray(0, 8));
  t.equal(parsed.cadence, 75, 'cadence preserved');
  t.equal(parsed.power, 200, 'power preserved');
  t.equal(parsed.totalEnergy, 500, 'complete tail field decoded before the truncation');
  t.equal(parsed.energyPerHour, undefined, 'truncated tail field is omitted');
  t.equal(parsed.heartRate, undefined, 'later tail fields are omitted');
  t.end();
});

test('parseIndoorBikeData() keeps strict validation through average power', t => {
  // flags 0x00c5 = speed absent, cadence, power, average power.
  // A frame truncated in average power still throws even though tail fields follow.
  t.throws(
    () => parseIndoorBikeData(frame(0x00c5, u16(150), s16(200))),
    /unable to parse message/,
    'average power truncation remains fatal'
  );
  t.end();
});

test('parseIndoorBikeData() reads power as a signed 16-bit value', t => {
  const high = parseIndoorBikeData(frame(0x0041, s16(2000)));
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
  const complete = parseIndoorBikeData(frame(0x00c5, u16(100), s16(400), s16(380)));
  t.equal(complete.cadence, 50, 'cadence decoded');
  t.equal(complete.power, 400, 'instantaneous power decoded');

  t.throws(
    () => parseIndoorBikeData(frame(0x00c5, u16(100), s16(400))),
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

test('IndoorBikeDataAssembler merges a split record until More Data is cleared', t => {
  const assembler = new IndoorBikeDataAssembler();
  // IC4/IC8 split capture shape: bit0=1 fragment carries cadence+power and no
  // speed; the bit0=0 completion carries instantaneous speed.
  const fragment = frame(0x0045, u16(160), s16(200)); // cadence 80 rpm, 200 W
  const completion = frame(0x0000, u16(1940)); // 19.40 km/h
  t.equal(assembler.push(fragment), null, 'More Data fragment is held');
  const record = assembler.push(completion);
  t.equal(record.cadence, 80, 'cadence merged from the fragment');
  t.equal(record.power, 200, 'power merged from the fragment');
  t.ok(Math.abs(record.speed - (1940 / 100) * (1000 / 3600)) < 1e-9, 'speed from the completion');
  t.end();
});

test('IndoorBikeDataAssembler merges multiple More Data fragments in bit order', t => {
  const assembler = new IndoorBikeDataAssembler();
  t.equal(assembler.push(frame(0x0041, s16(200))), null, 'first fragment (power) held');
  t.equal(assembler.push(frame(IBD_FLAG_MORE_DATA | FLAG_HEART_RATE, u8(142))), null, 'second fragment (HR) held');
  const record = assembler.push(frame(FLAG_INSTANTANEOUS_CADENCE, u16(3000), u16(180)));
  t.equal(record.power, 200, 'power from first fragment');
  t.equal(record.heartRate, 142, 'heart rate from second fragment');
  t.equal(record.cadence, 90, 'cadence from final frame');
  t.ok(Math.abs(record.speed - (3000 / 100) * (1000 / 3600)) < 1e-9, 'speed from final frame');
  t.end();
});

test('IndoorBikeDataAssembler emits complete bit0=0 frames immediately', t => {
  const assembler = new IndoorBikeDataAssembler();
  t.deepEqual(assembler.push(frame(0x0044, u16(0), u16(160), s16(150))), {
    cadence: 80, power: 150,
  }, 'speed 0 omitted; cadence/power decoded');
  t.deepEqual(assembler.push(frame(0x0000, u16(3600))), {speed: 10}, 'speed-only frame');
  t.deepEqual(assembler.push(frame(0x0000, u16(0))), {}, 'speed 0 with no other flags yields an empty record');
  t.end();
});

test('IndoorBikeDataAssembler does not stall when bit0 stays set on self-contained frames', t => {
  const assembler = new IndoorBikeDataAssembler();
  const repeat = frame(0x0045, u16(150), s16(100)); // 75 rpm, 100 W
  t.equal(assembler.push(repeat), null, 'first self-contained More Data frame is buffered');
  t.deepEqual(assembler.push(repeat), {cadence: 75, power: 100}, 'repeated field flags flush the previous record');
  t.deepEqual(assembler.push(repeat), {cadence: 75, power: 100}, 'telemetry keeps flowing on every notification');
  t.deepEqual(assembler.push(repeat), {cadence: 75, power: 100}, 'no stall and no blanking');
  t.end();
});

test('IndoorBikeDataAssembler discards a stale fragment instead of reviving old fields', t => {
  let now = 0;
  const assembler = new IndoorBikeDataAssembler({now: () => now, timeoutMs: 100});
  t.equal(assembler.push(frame(0x0045, u16(150), s16(200))), null, 'fragment buffered at t=0');
  now = 150;
  const record = assembler.push(frame(0x0000, u16(0))); // stopped bike, speed 0
  t.deepEqual(record, {}, 'stale power/cadence from the expired fragment is not restored');
  t.notOk('power' in record, 'older power does not reappear after the bike stopped');
  t.notOk('cadence' in record, 'older cadence does not reappear');
  t.equal(assembler.pending, null, 'expired fragment was cleared');
  t.equal(assembler.push(frame(0x0045, u16(150), s16(100))), null, 'a fresh fragment buffers normally');
  t.deepEqual(assembler.push(frame(0x0000, u16(1800))), {cadence: 75, power: 100, speed: 5}, 'fresh split record still merges');
  t.end();
});

test('IndoorBikeDataAssembler reset()/constructor API and malformed records reject safely', t => {
  const assembler = new IndoorBikeDataAssembler({now: () => 0, timeoutMs: 1});
  t.equal(assembler.push(frame(0x0041, s16(100))), null, 'pending fragment before an error');
  t.throws(() => assembler.push(frame(0x0045)), /unable to parse message/, 'malformed record rejects safely');
  t.deepEqual(assembler.push(frame(0x0000, u16(1800))), {speed: 5}, 'pending fragment was dropped by the error');
  t.end();
});
