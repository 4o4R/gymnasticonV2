import test from '../support/tape.js';
import {isHciAdapterName} from '../../util/adapter-detect.js';

test('isHciAdapterName() ignores the hciN:handle entries sysfs lists for open links', t => {
  t.ok(isHciAdapterName('hci0'), 'adapter');
  t.ok(isHciAdapterName('hci12'), 'multi-digit adapter');
  t.notOk(isHciAdapterName('hci0:64'), 'connection to a bike is not a second adapter');
  t.notOk(isHciAdapterName('hci0 & echo pwn'), 'shell metacharacters are not an adapter name');
  t.notOk(isHciAdapterName('hci'), 'missing index is not an adapter name');
  t.notOk(isHciAdapterName(undefined), 'undefined is not an adapter name');
  t.end();
});
