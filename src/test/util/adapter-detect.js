import test from '../support/tape.js';
import {isHciAdapterName} from '../../util/adapter-detect.js';

test('isHciAdapterName() ignores the hciN:handle entries sysfs lists for open links', t => {
  t.ok(isHciAdapterName('hci0'), 'adapter');
  t.ok(isHciAdapterName('hci12'), 'multi-digit adapter');
  t.notOk(isHciAdapterName('hci0:64'), 'connection to a bike is not a second adapter');
  t.end();
});
