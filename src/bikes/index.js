import fs from 'fs'; // Check for Peloton USB serial presence during autodetect.
import path from 'path';
import {BikeAutoDetector} from './auto-detect.js'; // Helper that centralizes BLE scan + classification logic.
import {FlywheelBikeClient, FLYWHEEL_LOCALNAME} from './flywheel.js'; // Flywheel BLE profile.
import {PelotonBikeClient} from './peloton.js'; // Peloton USB profile.
import {Ic4BikeClient, matchesIc4OrSchwinn290} from './ic4.js'; // Schwinn IC4 profile.
import {Ic5BikeClient, matchesIc5Name} from './ic5.js'; // LifeFitness IC5 profile built atop the IC4 implementation.
import {KeiserBikeClient, matchesKeiserName} from './keiser.js'; // Keiser broadcast profile.
import {BotBikeClient} from './bot.js'; // Simulation/bot mode profile.
import {createNameFilter, createAddressFilter} from '../util/ble-scan.js'; // BLE scanning utilities.
import {Ic8BikeClient} from './ic8.js'; // Schwinn IC8 / Bowflex C6 profile.
import {FtmsBikeClient, matchesFtmsName, createFtmsFilter, isIdleRestPending} from './ftms.js'; // Generic spec-compliant FTMS profile (e.g. iConsole+).
import {UnnamedBikeFinder, isResting, isRidden, mayBeIndoorBike} from './ftms-discovery.js'; // Finds standard bikes we don't know by name.

const NAME_MATCHERS = { // Heuristics used during autodetect to match advertising names.
  flywheel: createNameFilter(FLYWHEEL_LOCALNAME), // Flywheel bikes advertise a fixed prefix.
  ic4: matchesIc4OrSchwinn290, // Schwinn IC4 advertises "IC Bike" but Schwinn 290 variants reuse the same FTMS payloads.
  ic5: matchesIc5Name, // LifeFitness IC5 patterns.
  ftms: p => !isResting(p) && (matchesFtmsName(p) || isRidden(p)), // A bike ridden earlier reconnects without the head start.
  // A nameless CSC+FTMS advert may just be missing its name so far, so classifyUnnamedBike() handles those.
  ic8: p => Boolean(p?.advertisement?.localName) && Ic8BikeClient.matchesAdvertisement(p),
  keiser: matchesKeiserName, // Keiser M series broadcasts names that start with "M3".
};

const UNRIDDEN_RELEASE_MS = 180000; // Let go of a guessed bike nobody pedals, so it can't block the rider's own.

// Riders who pinned a specific bike never want us to pick a different one.
const PINNED_BIKE_OPTIONS = ['flywheelAddress', 'keiserAddress', 'keiserEquipmentId', 'ic4Address', 'ic5Address', 'ic8Address'];

function classifyUnnamedBike(options) {
  const acceptFtms = !PINNED_BIKE_OPTIONS.some(key => options[key] !== undefined && options[key] !== null);
  const isFtmsBike = createFtmsFilter(options.ftmsAddress);
  return peripheral => {
    if (!peripheral?.advertisement?.localName && Ic8BikeClient.matchesAdvertisement(peripheral)) {
      return 'ic8';
    }
    return acceptFtms && isFtmsBike(peripheral) && mayBeIndoorBike(peripheral) ? 'ftms' : null;
  };
}

function createFlywheelBikeClient(options, noble, peripheral) { // Factory for Flywheel bikes using optional MAC filter override.
  const filter = options.flywheelAddress
    ? createAddressFilter(options.flywheelAddress) // When caller specifies a MAC, narrow the scan accordingly.
    : createNameFilter(options.flywheelName); // Otherwise match on the advertised name.
  return new FlywheelBikeClient(noble, filter, {peripheral});
}

function createPelotonBikeClient(options) { // Factory for Peloton bikes using USB serial connection.
  return new PelotonBikeClient(options.pelotonPath);
}

function createIc4BikeClient(options, noble, peripheral) { // Factory for Schwinn IC4 bikes.
  const filter = options.ic4Address
    ? createAddressFilter(options.ic4Address) // Optional MAC pinning for IC4 consoles.
    : matchesIc4OrSchwinn290; // Match original IC Bike plus Schwinn 290 advert variations.
  return new Ic4BikeClient(noble, filter, {peripheral});
}

function createIc5BikeClient(options, noble, peripheral) { // Factory for LifeFitness IC5 bikes (inherits FTMS logic from IC4).
  return new Ic5BikeClient(noble, {
    peripheral,
    filter: options.ic5Address ? createAddressFilter(options.ic5Address) : matchesIc5Name,
  });
}

function createIc8BikeClient(options, noble, peripheral) { // Factory for Schwinn IC8 / Bowflex C6 bikes.
  return new Ic8BikeClient({
    noble,
    peripheral,
    address: options.ic8Address,
    config: {wheelCircumferenceM: options.speedFallback?.circumferenceM},
  }); // Construct the dedicated IC8 client with the shared noble instance.
}

function createFtmsBikeClient(options, noble, peripheral, {guessed = false} = {}) { // Factory for generic FTMS bikes, optionally pinned to a MAC address.
  return new FtmsBikeClient(noble, createFtmsFilter(options.ftmsAddress), {
    peripheral,
    idleTimeoutMs: (options.ftmsIdleTimeout ?? 0) * 1000,
    consoleSleepMs: (options.ftmsConsoleSleep ?? 0) * 1000,
    unriddenReleaseMs: guessed ? UNRIDDEN_RELEASE_MS : 0,
    scanCoordinator: options.scanCoordinator,
  });
}

function createKeiserBikeClient(options, noble, peripheral) { // Factory for Keiser bikes that broadcast as beacons.
  return new KeiserBikeClient(noble, {
    address: options.keiserAddress,
    equipmentId: options.keiserEquipmentId,
    scanCoordinator: options.scanCoordinator,
    bikeDisconnectTimeout: options.bikeDisconnectTimeout,
    quietDiscovery: options.quietDiscovery,
    peripheral,
  });
}

function createBotBikeClient(options) { // Factory for the simulation/bot profile.
  return new BotBikeClient(options.botPower, options.botCadence, options.botHost, options.botPort);
}

export function classifyUsbSerialDevice(devicePath, options = {}) { // Find the USB device attributes above a tty in sysfs.
  const fsApi = options.fs || fs;
  const ttyClassDir = options.ttyClassDir || '/sys/class/tty';
  const p = path.posix;
  try {
    const real = fsApi.realpathSync(devicePath); // Resolve /dev/serial/by-id links when present.
    const tty = p.basename(real);
    const deviceDir = fsApi.realpathSync(p.join(ttyClassDir, tty, 'device'));
    let dir = deviceDir;
    for (let climbs = 0; climbs <= 4; climbs += 1) {
      const vendorPath = p.join(dir, 'idVendor');
      const productPath = p.join(dir, 'idProduct');
      if (fsApi.existsSync(vendorPath) && fsApi.existsSync(productPath)) {
        const vendor = String(fsApi.readFileSync(vendorPath, 'utf8')).trim().toLowerCase();
        const product = String(fsApi.readFileSync(productPath, 'utf8')).trim().toLowerCase();
        return {ant: vendor === '0fcf', vendor, product}; // Garmin/Dynastream vendor is always an ANT+ stick.
      }
      if (dir === '/sys/devices' || dir === '/' || dir === '.') {
        break;
      }
      const parent = p.dirname(dir);
      if (parent === dir) {
        break;
      }
      dir = parent;
    }
  } catch (_err) {
    // Missing sysfs nodes or unreadable device paths are simply not ANT+ sticks.
  }
  return {ant: false, vendor: null, product: null};
}

export function isAntUsbStick(devicePath, options = {}) {
  return classifyUsbSerialDevice(devicePath, options).ant;
}

const factories = { // Map CLI bike types to factory functions.
  flywheel: createFlywheelBikeClient,
  peloton: createPelotonBikeClient,
  ic4: createIc4BikeClient,
  ic5: createIc5BikeClient,
  ic8: createIc8BikeClient,
  ftms: createFtmsBikeClient,
  keiser: createKeiserBikeClient,
  bot: createBotBikeClient,
  autodetect: autodetectBikeClient,
};

export function getBikeTypes() { // Expose the supported bike type keys so the CLI can present valid choices.
  return Object.keys(factories);
}

export function createBikeClient(options, noble) { // Main factory selector used by the App.
  const type = options.bike;
  const quiet = Boolean(options?.quietDiscovery);
  if (!quiet) console.log('[gym-cli] createBikeClient called with bike:', type);
  const factory = factories[type];
  if (!factory) { // Guard against typos or unsupported bike types.
    throw new Error(`Unknown bike type: ${type}`);
  }
  if (type !== 'autodetect' && !quiet) {
    console.log('[gym-cli] Fixed bike mode selected:', type);
  }
  return factory(options, noble);
}

async function autodetectBikeClient(options, noble) { // Attempt to identify the connected bike automatically.
  const quiet = Boolean(options?.quietDiscovery);
  const logDiscovery = (...args) => { if (!quiet) console.log(...args); };
  const warnDiscovery = (...args) => { if (!quiet) console.warn(...args); };
  logDiscovery('[gym-cli] Autodetect mode selected; scanning for supported bikes...');
  const fsApi = options.fs || fs;
  if (options.pelotonPath && fsApi.existsSync(options.pelotonPath)) {
    const usb = classifyUsbSerialDevice(options.pelotonPath, {fs: fsApi, ttyClassDir: options.ttyClassDir});
    if (usb.ant) {
      logDiscovery(`[gym-cli] Ignoring ${options.pelotonPath}: ANT+ stick ${usb.vendor}:${usb.product}, not a Peloton console`);
    } else {
      console.log('[gym-cli] Peloton USB detected at', options.pelotonPath);
      return createPelotonBikeClient(options, noble);
    }
  }

  // A console released by the FTMS idle timeout may already be asleep, so a
  // fresh autodetect scan would find nothing and fall back to another profile.
  // The FTMS client owns the sleep/wake wait; route straight back to it.
  if (isIdleRestPending()) {
    logDiscovery('[gym-cli] Reconnecting to the FTMS bike released while idle');
    return createFtmsBikeClient(options, noble);
  }

  const detector = new BikeAutoDetector(noble, NAME_MATCHERS, new UnnamedBikeFinder(classifyUnnamedBike(options))); // Reuse the shared detector so matcher updates live in one place.
  const configuredTimeout = Number(options.bikeConnectTimeout);
  const scanTimeoutMs = Number.isFinite(configuredTimeout) && configuredTimeout > 0
    ? configuredTimeout * 1000
    : 30000;

  // Teaching note: count *every* advertisement the radio sees (not just the
  // ones our matchers like) so a failed autodetect can tell users whether the
  // scan saw nothing at all (radio/advertising problem) or saw devices that
  // simply do not match a supported profile (matcher problem).
  let seenCount = 0;
  const seenNames = [];
  const onDiscovery = (peripheral) => {
    seenCount += 1;
    const name = peripheral?.advertisement?.localName || '(unnamed)';
    if (!seenNames.includes(name)) {
      seenNames.push(name);
    }
  };

  const match = await detector.detectBike(null, {
    allowDuplicates: true,
    active: true,
    timeoutMs: scanTimeoutMs,
    stopScanOnTimeout: true,
    onDiscovery,
  });

  if (match && match.type) { // When a peripheral was discovered, map it to the matching profile factory.
    const factory = factories[match.type];
    if (factory) {
      const advertName = match.peripheral?.advertisement?.localName;
      const addr = match.peripheral?.address;
      console.log(`[gym-cli] Autodetect matched ${match.type} (name=${advertName ?? 'unknown'} address=${addr ?? 'unknown'})`);
      return factory(options, noble, match.peripheral, {guessed: match.guessed});
    }
  }

  const configuredFallback = options.defaultBike || 'keiser'; // Nothing matched—fall back to the configured default (Keiser by default).
  let fallback = configuredFallback;
  if (fallback === 'autodetect') {
    warnDiscovery('[gym-cli] defaultBike cannot be "autodetect"; falling back to keiser');
    fallback = 'keiser';
  }
  const fallbackFactory = factories[fallback];
  if (!fallbackFactory) {
    throw new Error(`Unknown default bike type: ${fallback}`);
  }

  // Teaching note: a silent timeout is why users think "nothing is happening"
  // when the bike is turned off or already paired to a phone/watch/tablet.
  // Spell out what the scan actually saw and what to check before the retry.
  const seenNamesLabel = seenNames.slice(0, 8).join(', ') || 'none';
  logDiscovery(`[gym-cli] ⚠ No supported bike found after ${scanTimeoutMs / 1000}s of scanning (${seenCount} BLE device(s) seen: ${seenNamesLabel})`);
  if (seenCount === 0) {
    logDiscovery('[gym-cli]   • The radio saw no advertisements at all. This is a radio/scan issue, not a detection issue — a fixed bike type would see the same. Verify the radio works: run "sudo timeout 10 hcitool lescan"; if it lists nothing, restart Bluetooth (sudo systemctl restart bluetooth) or reset the adapter (sudo hciconfig hci0 down && sudo hciconfig hci0 up). Also confirm the bike is powered on, pedaled once, and not connected to a phone/watch/tablet.');
  } else {
    logDiscovery('[gym-cli]   • Devices were seen, but none of them is a supported bike. Pedal to wake the bike, and close any phone or tablet app that is already connected to it.');
  }
  logDiscovery(`[gym-cli] Autodetect falling back to default bike: ${fallback}`);
  return fallbackFactory(options, noble);
}
