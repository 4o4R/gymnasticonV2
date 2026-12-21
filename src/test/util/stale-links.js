import test from '../support/tape.js';
import {parseCentralLinks, releaseUntrackedLinks} from '../../util/stale-links.js';

const HCITOOL_CON = `Connections:
\t< LE E0:DF:01:C6:26:80 handle 64 state 1 lm CENTRAL 
\t> LE 90:F1:57:06:72:E7 handle 65 state 1 lm PERIPHERAL 
\t< ACL 00:11:22:33:44:55 handle 12 state 1 lm MASTER AUTH ENCRYPT
`;

test('parseCentralLinks() keeps LE links this host opened as central', t => {
  t.deepEqual(parseCentralLinks(HCITOOL_CON), [{address: 'e0:df:01:c6:26:80', handle: 64}], 'bike link only; the watch link is peripheral');
  t.deepEqual(parseCentralLinks('\t< LE E0:DF:01:C6:26:80 handle 64 state 1 lm MASTER'), [{address: 'e0:df:01:c6:26:80', handle: 64}], 'older BlueZ wording');
  t.deepEqual(parseCentralLinks(''), [], 'no links');
  t.end();
});

// links: what `hcitool con` reports. A disconnect we send removes the link shortly after.
function fakeNoble(links, handles = {}) {
  const hci = {
    disconnected: [],
    disconnect(handle) {
      this.disconnected.push(handle);
      setTimeout(() => links.splice(links.findIndex(l => l.handle === handle), 1), 20);
    },
  };
  return {_bindings: {_hci: hci, _handles: handles}};
}

test('releaseUntrackedLinks() closes links no noble instance tracks and waits for them', async t => {
  const links = [
    {address: 'e0:df:01:c6:26:80', handle: 64}, // lost by noble
    {address: 'aa:bb:cc:dd:ee:01', handle: 66}, // the bike noble's current link
    {address: 'aa:bb:cc:dd:ee:02', handle: 67}, // a heart-rate strap on another noble instance
  ];
  const bikeNoble = fakeNoble(links, {66: 'bike', bike: 66});
  const hrNoble = {_bindings: {_handles: {67: 'hr', hr: 67}}};
  const released = await releaseUntrackedLinks([bikeNoble, hrNoble], 'hci0', {list: () => links, log: () => {}});
  t.equal(released, 1, 'one stale link');
  t.deepEqual(bikeNoble._bindings._hci.disconnected, [64], 'only the untracked handle is disconnected');
  t.deepEqual(links.map(l => l.handle), [66, 67], 'resolves after the link is gone');
  t.end();
});

test('releaseUntrackedLinks() does nothing without HCI bindings', async t => {
  let listed = false;
  const released = await releaseUntrackedLinks([{}, null], 'hci0', {list: () => { listed = true; return []; }});
  t.equal(released, 0);
  t.equal(listed, false, 'does not even run hcitool for a stub noble');
  t.end();
});
