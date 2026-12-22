import {execFileSync} from 'child_process';
import {monotonicMs} from './time.js';
import {normalizeAdapterName} from './adapter-id.js';

// A link to the bike that noble no longer tracks is never closed by anyone: the bike stays
// connected, stops advertising, and every later scan for it comes back empty. This happens when
// a disconnect isn't confirmed before the app moves on (an unresponsive peer makes the controller
// wait out the full supervision timeout). Close such links before looking for the bike again.

const CENTRAL_LINK = /^\s*[<>]\s+LE\s+([0-9A-F:]{17})\s+handle\s+(\d+)\b.*\blm\s+(CENTRAL|MASTER)\b/i;
const POLL_MS = 100;
const RELEASE_TIMEOUT_MS = 3000; // longer than noble's 2 s supervision timeout

/** Parse `hcitool con` output into the LE links this host opened as central. */
export function parseCentralLinks(output) {
  return String(output || '').split('\n').map(line => CENTRAL_LINK.exec(line)).filter(Boolean)
    .map(([, address, handle]) => ({address: address.toLowerCase(), handle: Number(handle)}));
}

export function listCentralLinks(adapter = 'hci0') {
  try {
    const output = execFileSync('hcitool', ['-i', adapter, 'con'], {encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 2000});
    return parseCentralLinks(output);
  } catch (_error) {
    return []; // no hcitool or no adapter: nothing we can check
  }
}

async function waitUntil(predicate, timeoutMs) {
  const deadline = monotonicMs() + timeoutMs;
  while (!predicate()) {
    if (monotonicMs() >= deadline) return false;
    await new Promise(resolve => setTimeout(resolve, POLL_MS));
  }
  return true;
}

function nobleAdapterName(noble) {
  // noble instances remember the adapter they were bound to; fall back to the
  // ambient env only for legacy callers that did not go through initializeBluetooth.
  const stashed = normalizeAdapterName(noble?.__gymnasticonAdapterId);
  if (stashed) {
    return stashed;
  }
  const env = process.env.NOBLE_HCI_DEVICE_ID;
  if (env !== undefined && env !== null && String(env).trim() !== '') {
    return normalizeAdapterName(env);
  }
  return null;
}

/**
 * Disconnect central links on `adapter` that none of `nobles` tracks (the app's own bike and
 * sensor links are left alone). Connection handles are per-controller, so only noble
 * instances bound to the same adapter may protect a handle or supply the HCI binding.
 * Resolves to the number of links released.
 */
export async function releaseUntrackedLinks(nobles, adapter = 'hci0', {list = listCentralLinks, timeoutMs = RELEASE_TIMEOUT_MS, log = console.log} = {}) {
  const instances = [...new Set((Array.isArray(nobles) ? nobles : [nobles]).filter(Boolean))];
  const targetAdapter = normalizeAdapterName(adapter) || adapter;
  // Instances without any adapter identity are legacy/stub doubles; keep treating
  // them as belonging to the requested adapter, but never mix explicitly-bound radios.
  const bound = instances.filter((noble) => {
    const name = nobleAdapterName(noble);
    return !name || name === targetAdapter;
  });
  const hci = bound.map(noble => noble?._bindings?._hci).find(candidate => typeof candidate?.disconnect === 'function');
  if (!hci) return 0; // stub noble or no HCI bindings for this adapter
  const tracked = handle => bound.some(noble => noble?._bindings?._handles?.[handle] !== undefined);
  const stale = list(targetAdapter).filter(link => !tracked(link.handle));
  for (const {address, handle} of stale) {
    log(`[ble] closing untracked link to ${address} (handle ${handle})`);
    hci.disconnect(handle);
  }
  if (stale.length) {
    const handles = new Set(stale.map(link => link.handle));
    await waitUntil(() => !list(targetAdapter).some(link => handles.has(link.handle)), timeoutMs);
  }
  return stale.length;
}
