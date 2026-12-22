import test from '../support/tape.js';
import {spawnSync} from 'child_process';
import {createRequire} from 'module';
import fs from 'fs';
import path from 'path';
import {fileURLToPath} from 'url';
import {loadDependency, toDefaultExport} from '../../util/optional-deps.js';

const requireFromHere = createRequire(import.meta.url);
const {patchDependencies} = requireFromHere('../../../scripts/patch-dependencies.cjs');
const Ant = toDefaultExport(loadDependency('gd-ant-plus', '../../../stubs/gd-ant-plus.cjs', import.meta));
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

function expectedChecksum(bytes) {
  let checksum = 0;
  for (const value of bytes) {
    checksum = (checksum ^ value) & 0xff;
  }
  return checksum;
}

function buggyChecksum(bytes) {
  let checksum = 0;
  for (const value of bytes) {
    checksum = (checksum ^ value) % 0xff;
  }
  return checksum;
}

function nextDeviceId(base, offset) {
  return ((base - 1 + offset) % 0xffff) + 1;
}

const realPackage = Ant && Ant.Messages && typeof Ant.Messages.getChecksum === 'function';

if (!realPackage) {
  test('gd-ant-plus checksum tests', t => {
    t.skip('gd-ant-plus is running from the development stub');
    t.end();
  });
} else {
  test('gd-ant-plus getChecksum matches XOR for every byte value', t => {
    const {Messages} = Ant;
    let mismatches = 0;
    for (let value = 0; value < 256; value++) {
      if (Messages.getChecksum([value]) !== value) {
        mismatches++;
      }
      if (Messages.getChecksum([0xff, value]) !== ((0xff ^ value) & 0xff)) {
        mismatches++;
      }
      const message = Messages.buildMessage([value], 0x4e);
      const body = message.subarray(0, message.length - 1);
      if (message[message.length - 1] !== expectedChecksum(body)) {
        mismatches++;
      }
    }
    t.equal(mismatches, 0, 'all 256 byte values produce a valid XOR checksum');
    t.equal(Messages.getChecksum([0xff]), 0xff, 'the value 0xFF is not reduced to 0');
    t.equal(Messages.getChecksum([0x12, 0x34, 0x56, 0x78]),
      expectedChecksum([0x12, 0x34, 0x56, 0x78]), 'multi-byte XOR matches the ANT checksum definition');
    t.notEqual(Messages.getChecksum([0xff]), buggyChecksum([0xff]),
      'patched implementation differs from the buggy % 0xFF formula at the boundary value');
    t.end();
  });

  test('patched gd-ant-plus builds valid checksums for every device id in channel setup', t => {
    const {Messages} = Ant;
    let buggyFailureIds = 0;
    let patchedFailures = 0;
    let defaultUsesBuggyFormula = false;
    const failingExamples = [];
    for (let baseId = 1; baseId <= 0xffff; baseId++) {
      const profiles = [
        [1, baseId, 0x0b],
        [2, nextDeviceId(baseId, 1), 0x79],
        [3, nextDeviceId(baseId, 2), 0x78],
        [4, nextDeviceId(baseId, 3), 0x7b],
        [5, nextDeviceId(baseId, 4), 0x7a],
        [6, nextDeviceId(baseId, 5), 0x11],
      ];
      let buggyWouldFail = false;
      for (const [channel, deviceId, deviceType] of profiles) {
        const message = Messages.setDevice(channel, deviceId, deviceType, 1);
        const body = message.subarray(0, message.length - 1);
        const expected = expectedChecksum(body);
        if (message[message.length - 1] !== expected) {
          patchedFailures++;
        }
        if (buggyChecksum(body) !== expected) {
          buggyWouldFail = true;
        }
      }
      if (buggyWouldFail) {
        buggyFailureIds++;
        if (failingExamples.length < 5) {
          failingExamples.push(baseId);
        }
      }
      if (baseId === 21234) {
        defaultUsesBuggyFormula = buggyWouldFail;
      }
    }
    t.equal(patchedFailures, 0, 'no channel setup message has an invalid checksum for any of 65535 device ids');
    t.equal(buggyFailureIds, 4582, 'reproduces the 4582 of 65535 device ids broken by the old formula');
    t.deepEqual(failingExamples, [4, 5, 6, 8, 10], 'known failing ids are present');
    t.equal(defaultUsesBuggyFormula, false, 'default device id 21234 was clean under the old formula');
    for (const id of [4, 5, 6, 8, 10, 21234]) {
      const message = Messages.setDevice(1, id, 0x0b, 1);
      t.equal(message[message.length - 1], expectedChecksum(message.subarray(0, message.length - 1)),
        `patched dependency checksum is correct for device id ${id}`);
    }
    t.end();
  });

  test('patch-dependencies script is idempotent against the installed dependency', t => {
    const script = path.join(repoRoot, 'scripts', 'patch-dependencies.cjs');
    const first = spawnSync(process.execPath, [script], {cwd: repoRoot, encoding: 'utf8'});
    t.equal(first.status, 0, `first patch run exits 0 (${first.stderr || first.stdout})`);
    const second = spawnSync(process.execPath, [script], {cwd: repoRoot, encoding: 'utf8'});
    t.equal(second.status, 0, `second patch run exits 0 (${second.stderr || second.stdout})`);
    const combined = `${first.stdout}${second.stdout}`;
    t.ok(/patch-dependencies/.test(combined), 'script reports its patch status');
    t.ok(/(patched|already applied)/i.test(combined), 'script reports patched or already applied');
    t.notOk(/expected file not found|verification failed/.test(first.stderr + second.stderr),
      'script does not report errors for a valid install');
    t.end();
  });
}

test('patch-dependencies patches a buggy fixture idempotently and errors on missing expected files', t => {
  const tempRoot = fs.mkdtempSync(path.join(repoRoot, '.patch-dependencies-test-'));
  try {
    const packageDir = path.join(tempRoot, 'node_modules', 'gd-ant-plus');
    fs.mkdirSync(path.join(packageDir, 'build'), {recursive: true});
    fs.mkdirSync(path.join(packageDir, 'src'), {recursive: true});
    fs.writeFileSync(path.join(packageDir, 'package.json'),
      JSON.stringify({name: 'gd-ant-plus', version: '0.0.29'}));
    const buggySource = [
      'class Messages {',
      '  static getChecksum(message) {',
      '    let checksum = 0;',
      '    message.forEach((byte) => {',
      '      checksum = (checksum ^ byte) % 0xFF;',
      '    });',
      '    return checksum;',
      '  }',
      '}',
      '',
    ].join('\n');
    const buildFile = path.join(packageDir, 'build', 'ant.js');
    fs.writeFileSync(buildFile, buggySource);
    const quiet = {log() {}, warn() {}};

    const first = patchDependencies({rootDir: tempRoot, ...quiet});
    t.equal(first.status, 'patched', 'buggy fixture is patched');
    t.deepEqual(first.patched, [path.join('build', 'ant.js')], 'reports patched build file');
    const updated = fs.readFileSync(buildFile, 'utf8');
    t.ok(updated.includes('(checksum ^ byte) & 0xFF'), 'fixture now uses & 0xFF');
    t.ok(updated.includes('gym-patch:gd-ant-plus-checksum'), 'fixture carries the patch marker');
    t.notOk(updated.includes('% 0xFF'), 'buggy expression is gone');

    const second = patchDependencies({rootDir: tempRoot, ...quiet});
    t.equal(second.status, 'already-patched', 'second run is a no-op');
    t.deepEqual(second.patched, [], 'second run changes nothing');
    t.equal(fs.readFileSync(buildFile, 'utf8'), updated, 'file content unchanged on second run');

    fs.unlinkSync(buildFile);
    t.throws(() => patchDependencies({rootDir: tempRoot, ...quiet}), /expected file not found/,
      'missing build/ant.js in an installed package is a clear error');
  } finally {
    fs.rmSync(tempRoot, {recursive: true, force: true});
  }
  t.end();
});
