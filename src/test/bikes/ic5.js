import test from '../support/tape.js';
import {Ic5BikeClient, matchesIc5Name} from '../../bikes/ic5.js';

test('matchesIc5Name() accepts IC5 and bike-specific names only', t => {
  t.plan(12);
  t.equal(matchesIc5Name({advertisement: {localName: 'IC5 Bike'}}), true, 'IC5 short name');
  t.equal(matchesIc5Name({advertisement: {localName: 'Life Fitness IC5'}}), true, 'Life Fitness IC5');
  t.equal(matchesIc5Name({advertisement: {localName: 'Life Fitness Indoor Bike'}}), true, 'Life Fitness indoor bike');
  t.equal(matchesIc5Name({advertisement: {localName: 'Bike Life Fitness'}}), true, 'bike then brand');
  t.equal(matchesIc5Name({advertisement: {localName: 'Life Fitness Treadmill'}}), false, 'other Life Fitness equipment');
  t.equal(matchesIc5Name({advertisement: {localName: 'Life Fitness'}}), false, 'bare brand is ambiguous');
  t.equal(matchesIc5Name({advertisement: {localName: 'IC Bike'}}), false, 'IC4 name is not an IC5');
  t.equal(matchesIc5Name({advertisement: {localName: 'Nordic5'}}), false, 'Nordic5 is not an IC5');
  t.equal(matchesIc5Name({advertisement: {localName: 'Sonic5'}}), false, 'Sonic5 is not an IC5');
  t.equal(matchesIc5Name({advertisement: {localName: 'Music5'}}), false, 'Music5 is not an IC5');
  t.equal(matchesIc5Name({advertisement: {}}), false, 'missing name');
  t.equal(matchesIc5Name(null), false, 'missing peripheral');
  t.end();
});

test('Ic5BikeClient uses the IC5 name filter by default', t => {
  t.plan(3);
  const client = new Ic5BikeClient({});
  t.equal(Ic5BikeClient.label, 'life-fitness-ic5', 'stable label');
  t.equal(client.filter({advertisement: {localName: 'Life Fitness IC5'}}), true, 'matches an IC5');
  t.equal(client.filter({advertisement: {localName: 'Life Fitness Treadmill'}}), false, 'rejects other equipment');
  t.end();
});

test('Ic5BikeClient supports MAC address pinning', t => {
  t.plan(3);
  const client = new Ic5BikeClient({}, {address: 'AA:BB:CC:DD:EE:FF'});
  t.equal(client.filter({address: 'aa:bb:cc:dd:ee:ff'}), true, 'matches pinned address');
  t.equal(client.filter({address: '11:22:33:44:55:66'}), false, 'rejects other addresses');
  t.equal(Ic5BikeClient.matchesAdvertisement({advertisement: {localName: 'Life Fitness'}}), false,
    'autodetect does not claim ambiguous Life Fitness devices');
  t.end();
});

test('Ic5BikeClient merges split FTMS records like the IC4 profile', t => {
  const client = new Ic5BikeClient(null, {filter: () => true});
  const stats = [];
  client.on('stats', value => stats.push(value));
  const fragment = Buffer.from('4500a000c800', 'hex'); // bit0=1: cadence 80, power 200
  const completion = Buffer.from('00009407', 'hex'); // bit0=0: 19.40 km/h
  client.onReceive(fragment);
  t.equal(stats.length, 0, 'fragment held until the record completes');
  client.onReceive(completion);
  t.equal(stats.length, 1, 'merged record published');
  t.equal(stats[0].power, 200, 'power decoded');
  t.equal(stats[0].cadence, 80, 'cadence decoded');
  t.ok(Math.abs(stats[0].speed - (1940 / 100) * (1000 / 3600)) < 1e-9, 'speed decoded');
  client.onReceive(fragment);
  client.onReceive(completion);
  t.equal(stats.every(s => s.power === 200 && s.cadence === 80), true, 'no blank frames across split records');
  t.end();
});
