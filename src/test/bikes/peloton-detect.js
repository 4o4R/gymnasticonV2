import {EventEmitter} from 'events';

import test from '../support/tape.js';
import {createBikeClient, isAntUsbStick} from '../../bikes/index.js';
import {KeiserBikeClient} from '../../bikes/keiser.js';
import {PelotonBikeClient} from '../../bikes/peloton.js';

function createFakeFs(files, links) {
  const realPaths = new Map(Object.entries(links || {}));
  return {
    existsSync(filePath) {
      return Object.prototype.hasOwnProperty.call(files, filePath) ||
        realPaths.has(filePath);
    },
    realpathSync(filePath) {
      if (realPaths.has(filePath)) {
        return realPaths.get(filePath);
      }
      if (Object.prototype.hasOwnProperty.call(files, filePath)) {
        return filePath;
      }
      throw new Error(`ENOENT: ${filePath}`);
    },
    readFileSync(filePath) {
      if (!Object.prototype.hasOwnProperty.call(files, filePath)) {
        throw new Error(`ENOENT: ${filePath}`);
      }
      return files[filePath];
    },
  };
}

function usbDeviceFiles(deviceDir, vendor, product) {
  return {
    [`${deviceDir}/idVendor`]: `${vendor}\n`,
    [`${deviceDir}/idProduct`]: `${product}\n`,
  };
}

test('isAntUsbStick() walks from a ttyUSB port directory to its USB device vendor', t => {
  const deviceDir = '/sys/devices/platform/soc/1-1.3';
  const portDir = `${deviceDir}/1-1.3:1.0/ttyUSB0`;
  const fs = createFakeFs(
    usbDeviceFiles(deviceDir, '0fcf', '1009'),
    {
      '/dev/ttyUSB0': '/dev/ttyUSB0',
      '/sys/class/tty/ttyUSB0/device': portDir,
    },
  );
  t.equal(isAntUsbStick('/dev/ttyUSB0', {fs}), true, 'Garmin ANT USB-m ttyUSB is detected');
  t.end();
});

test('isAntUsbStick() detects a ttyACM Garmin device by vendor', t => {
  const deviceDir = '/sys/devices/platform/soc/1-1.2';
  const interfaceDir = `${deviceDir}/1-1.2:1.0`;
  const fs = createFakeFs(
    usbDeviceFiles(deviceDir, '0fcf', '9999'),
    {
      '/dev/ttyACM0': '/dev/ttyACM0',
      '/sys/class/tty/ttyACM0/device': interfaceDir,
    },
  );
  t.equal(isAntUsbStick('/dev/ttyACM0', {fs}), true, '0fcf vendor is treated as ANT+ regardless of product');
  t.end();
});

test('isAntUsbStick() leaves an FTDI Peloton cable classified as a Peloton', t => {
  const deviceDir = '/sys/devices/platform/soc/1-1.4';
  const portDir = `${deviceDir}/1-1.4:1.0/ttyUSB0`;
  const fs = createFakeFs(
    usbDeviceFiles(deviceDir, '0403', '6001'),
    {
      '/dev/ttyUSB0': '/dev/ttyUSB0',
      '/sys/class/tty/ttyUSB0/device': portDir,
    },
  );
  t.equal(isAntUsbStick('/dev/ttyUSB0', {fs}), false, 'FTDI adapter is not treated as ANT+');
  t.end();
});

test('isAntUsbStick() safely handles a missing sysfs device', t => {
  const fs = createFakeFs({}, {
    '/dev/ttyUSB0': '/dev/ttyUSB0',
  });
  t.doesNotThrow(() => isAntUsbStick('/dev/ttyUSB0', {fs}), 'missing sysfs does not throw');
  t.equal(isAntUsbStick('/dev/ttyUSB0', {fs}), false, 'missing sysfs is not ANT+');
  t.end();
});

test('autodetect does not select Peloton when ttyUSB0 is an ANT+ stick', async t => {
  const deviceDir = '/sys/devices/platform/soc/1-1.3';
  const portDir = `${deviceDir}/1-1.3:1.0/ttyUSB0`;
  const fs = createFakeFs(
    usbDeviceFiles(deviceDir, '0fcf', '1009'),
    {
      '/dev/ttyUSB0': '/dev/ttyUSB0',
      '/sys/class/tty/ttyUSB0/device': portDir,
    },
  );
  const noble = new EventEmitter();
  noble.startScanningAsync = async () => {};
  noble.stopScanningAsync = async () => {};
  const logs = [];
  const originalLog = console.log;
  console.log = (...args) => { logs.push(args.join(' ')); };
  try {
    const client = await createBikeClient({
      bike: 'autodetect',
      defaultBike: 'keiser',
      bikeConnectTimeout: 0.002,
      pelotonPath: '/dev/ttyUSB0',
      fs,
    }, noble);
    t.ok(client instanceof KeiserBikeClient, 'falls through to BLE autodetect instead of creating Peloton');
    t.notOk(client instanceof PelotonBikeClient, 'Peloton client is not created');
    const text = logs.join('\n');
    t.ok(text.includes('Ignoring /dev/ttyUSB0: ANT+ stick 0fcf:1009, not a Peloton console'),
      'logs why the serial path was skipped');
  } finally {
    console.log = originalLog;
  }
  t.end();
});
