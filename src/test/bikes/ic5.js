import test from '../support/tape.js';
import {Ic5BikeClient, matchesIc5Name} from '../../bikes/ic5.js';

test('matchesIc5Name() accepts IC5 and bike-specific names only', t => {
  t.plan(9);
  t.equal(matchesIc5Name({advertisement: {localName: 'IC5 Bike'}}), true, 'IC5 short name');
  t.equal(matchesIc5Name({advertisement: {localName: 'Life Fitness IC5'}}), true, 'Life Fitness IC5');
  t.equal(matchesIc5Name({advertisement: {localName: 'Life Fitness Indoor Bike'}}), true, 'Life Fitness indoor bike');
  t.equal(matchesIc5Name({advertisement: {localName: 'Bike Life Fitness'}}), true, 'bike then brand');
  t.equal(matchesIc5Name({advertisement: {localName: 'Life Fitness Treadmill'}}), false, 'other Life Fitness equipment');
  t.equal(matchesIc5Name({advertisement: {localName: 'Life Fitness'}}), false, 'bare brand is ambiguous');
  t.equal(matchesIc5Name({advertisement: {localName: 'IC Bike'}}), false, 'IC4 name is not an IC5');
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
