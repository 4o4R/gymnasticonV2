import test from '../support/tape.js';
import {formatConfigReport} from '../../app/gymnasticon-app.js';

test('formatConfigReport lists every config setting and notes overrides', t => {
  const lines = formatConfigReport({
    configPath: '/etc/gymnasticon.json',
    source: 'file',
    fileConfig: {_comment: 'skip me', bike: 'keiser', powerScale: 1, serverAdapter: 'hci1', antDeviceId: 11234},
    effectiveOptions: {bike: 'keiser', powerScale: 1.1, serverAdapter: 'hci0', antDeviceId: 11234},
    providedOptions: new Set(['powerScale']),
  });
  t.equal(lines[0], '[gym-cli] Config read from /etc/gymnasticon.json (4 settings):', 'header names the file and count');
  t.ok(lines.includes('[gym-cli]   bike = "keiser"'), 'unchanged setting printed as key = value');
  t.ok(lines.includes('[gym-cli]   antDeviceId = 11234'), 'numbers printed without quotes');
  t.ok(lines.includes('[gym-cli]   powerScale = 1  -> using 1.1 (command-line flag)'), 'CLI override is noted');
  t.ok(lines.includes('[gym-cli]   serverAdapter = "hci1"  -> using "hci0" (adjusted at startup)'), 'startup adjustment is noted');
  t.notOk(lines.some(line => line.includes('_comment')), 'comment keys are skipped');
  t.end();
});

test('formatConfigReport marks required fields filled from defaults', t => {
  const lines = formatConfigReport({
    configPath: '/etc/gymnasticon.json',
    source: 'file',
    fileConfig: {powerScale: 0.92, bike: 'ic4', serverName: 'GymnasticonV2'},
    filledFromDefaults: ['bike', 'serverName'],
  });
  t.equal(lines[0], '[gym-cli] Config read from /etc/gymnasticon.json (1 setting):', 'only settings actually in the file are counted');
  t.ok(lines.includes('[gym-cli]   powerScale = 0.92'), 'file setting printed normally');
  t.ok(lines.includes('[gym-cli]   bike = "ic4"  (not in file; default)'), 'filled field is marked');
  t.end();
});

test('formatConfigReport explains a created default or a failed load', t => {
  const created = formatConfigReport({configPath: '/tmp/g.json', source: 'default', fileConfig: {bike: 'autodetect'}});
  t.ok(created[0].includes('not found; created it with default settings'), 'created default is reported');
  t.equal(created[1], '[gym-cli]   bike = "autodetect"', 'default settings are listed');
  const failed = formatConfigReport({configPath: '/tmp/g.json', source: null, fileConfig: {}});
  t.equal(failed.length, 1, 'failed load prints a single line');
  t.ok(failed[0].includes('No settings read'), 'failed load is explained');
  t.end();
});
