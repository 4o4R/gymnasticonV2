import test from '../support/tape.js';
import {mkdtempSync, writeFileSync, rmSync} from 'fs';
import {join} from 'path';
import {tmpdir} from 'os';
import {ConfigManager} from '../../config/index.js';

function withConfigFile(contents, fn) {
  const dir = mkdtempSync(join(tmpdir(), 'gymnasticon-config.'));
  const path = join(dir, 'gymnasticon.json');
  writeFileSync(path, contents);
  return Promise.resolve(fn(path)).finally(() => rmSync(dir, {recursive: true, force: true}));
}

test('ConfigManager keeps a partial config and fills required fields from defaults', async t => {
  await withConfigFile('{"power-scale": 0.92}', async (path) => {
    const manager = new ConfigManager(path, {bike: 'ic4', serverName: 'GymnasticonV2', powerScale: 1});
    const config = await manager.load();
    t.equal(config.powerScale, 0.92, 'partial file settings are kept (kebab-case normalized)');
    t.equal(config.bike, 'ic4', 'missing bike filled from defaults');
    t.equal(config.serverName, 'GymnasticonV2', 'missing serverName filled from defaults');
    t.deepEqual(manager.filledFromDefaults, ['bike', 'serverName'], 'filled fields are recorded');
    t.equal(manager.source, 'file', 'source is the file');
  });
  t.end();
});

test('ConfigManager leaves a complete config untouched', async t => {
  await withConfigFile('{"bike": "keiser", "serverName": "Mine"}', async (path) => {
    const manager = new ConfigManager(path, {bike: 'ic4', serverName: 'GymnasticonV2'});
    const config = await manager.load();
    t.equal(config.bike, 'keiser', 'file value wins over default');
    t.deepEqual(manager.filledFromDefaults, [], 'nothing filled');
  });
  t.end();
});

test('ConfigManager still rejects a required field with no default', async t => {
  await withConfigFile('{"powerScale": 1}', async (path) => {
    const manager = new ConfigManager(path, {serverName: 'GymnasticonV2'});
    try {
      await manager.load();
      t.fail('expected a missing-field error');
    } catch (error) {
      t.match(error.message, /Missing required config field\(s\): bike/, 'error names the field without a default');
    }
  });
  t.end();
});
