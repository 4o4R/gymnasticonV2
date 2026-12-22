// Detect available Bluetooth adapters and ANT+ sticks so the CLI can auto-configure itself on Pi hardware.

import {execFileSync} from 'child_process';
import fs from 'fs';
import path from 'path';

const BLUETOOTH_SYSFS = '/sys/class/bluetooth';

// /sys/class/bluetooth also lists each open link as hciN:handle; those are not adapters.
// Only hciN names are ever accepted by helpers that hand the name to system tools.
export function isHciAdapterName(name) {
  return /^hci\d+$/.test(String(name ?? ''));
}

function discoverAdapters() {
  if (!fs.existsSync(BLUETOOTH_SYSFS)) {
    return [];
  }
  return fs
    .readdirSync(BLUETOOTH_SYSFS)
    .filter(isHciAdapterName)
    .map((name) => {
      const node = path.join(BLUETOOTH_SYSFS, name);
      let modalias = '';
      let devicePath = '';
      try {
        modalias = fs.readFileSync(path.join(node, 'device', 'modalias'), 'utf8').trim();
      } catch (error) {
        // ignore missing modalias
      }
      try {
        devicePath = fs.realpathSync(path.join(node, 'device'));
      } catch (error) {
        // ignore missing device symlink
      }
      let type = 'unknown';
      const lowerModalias = modalias.toLowerCase();
      const lowerDevicePath = devicePath.toLowerCase();
      if (lowerModalias.startsWith('usb:') || lowerDevicePath.includes('/usb')) {
        type = 'usb';
      } else if (
        lowerModalias.startsWith('platform:') ||
        lowerModalias.startsWith('brcm:') ||
        lowerModalias.startsWith('sdio:') ||
        lowerModalias.startsWith('of:') ||
        lowerDevicePath
      ) {
        type = 'builtin';
      }
      return { name, type, modalias, devicePath };
    })
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
}

function bringUpAdapters(adapters) {
  adapters.forEach(({ name }) => {
    if (!isHciAdapterName(name)) {
      return;
    }
    try {
      execFileSync('hciconfig', [name, 'up'], { stdio: 'ignore' });
    } catch (_) {
      // ignore failures so detection keeps running
    }
  });
}

export function detectAdapters() {
  const summary = {
    bikeAdapter: 'hci0',
    serverAdapter: 'hci0',
    antPresent: false,
    multiAdapter: false,
    adapters: [],
  };

  const adapters = discoverAdapters();
  bringUpAdapters(adapters);
  Object.assign(summary, chooseAdapterRoles(adapters));

  try {
    const usbList = execFileSync('lsusb', [], { stdio: ['ignore', 'pipe', 'ignore'] })
      .toString()
      .toLowerCase();
    summary.antPresent = /\b0fcf:10(06|08|09)\b/.test(usbList);
  } catch (_error) {
    // leave antPresent false if lsusb fails.
  }

  return summary;
}

export function chooseAdapterRoles(adapters = []) {
  const summary = {
    bikeAdapter: 'hci0',
    serverAdapter: 'hci0',
    multiAdapter: false,
    adapters: adapters.map(a => a.name).filter(Boolean),
  };

  const candidates = adapters.filter((adapter) => adapter?.name);
  const nonUsb = candidates.filter((adapter) => adapter.type !== 'usb');
  const usb = candidates.filter((adapter) => adapter.type === 'usb');
  const allowDual = candidates.length >= 2;

  // Pi onboard UART radios do not always expose a useful modalias. Treat any
  // non-USB controller as the preferred bike scanner, then put USB radios on
  // BLE advertising where possible.
  if (nonUsb.length >= 1) {
    summary.bikeAdapter = nonUsb[0].name;
    summary.serverAdapter = allowDual && (usb[0]?.name || nonUsb[1]?.name)
      ? (usb[0]?.name || nonUsb[1]?.name)
      : nonUsb[0].name;
  } else if (usb.length >= 1) {
    summary.bikeAdapter = usb[0].name;
    summary.serverAdapter = allowDual && usb[1]?.name ? usb[1].name : usb[0].name;
  }
  summary.multiAdapter = allowDual;

  return summary;
}

