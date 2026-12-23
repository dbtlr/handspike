// A second Hub process for `processes.test.ts`, run with Bun: it changes the store of the database
// it is given while the test's own process opens the same database.
//
//   bun other-process.fixture.ts <database> <action> <marker>
//
// `pair-slowly` stops for a while in the middle of raising the trust count, as a pairing does.
// `die` replaces the entry `tls-anchor` in a record that raises the trust count, and kills itself at
// the raise point that <marker> names. `pair-often` raises it five times. `rotate-often` rotates the store
// key twenty times. Each of the others writes <marker> once its change is under way.

import { writeFileSync } from 'node:fs';

import { openDatabase } from '../database/open.js';
import { rotateKey } from './keys.js';
import { atRaisePoint, isRaisePoint } from './raise-points.fixture.js';
import { needRaise, raiseTrustCount, readState, recordRaising, writeState } from './state.js';
import { hubStore } from './store.js';

const [path = '', action = '', marker = ''] = Bun.argv.slice(2);
const database = openDatabase(path);

if (action === 'pair-often') {
  writeFileSync(marker, 'started');
  for (let index = 0; index < 5; index += 1) {
    raiseTrustCount(database);
  }
} else if (action === 'die' && isRaisePoint(marker)) {
  atRaisePoint(database, marker, () => {
    // oxlint-disable-next-line @loomcli/host-bypass -- this process stands for a Hub that is killed.
    process.kill(process.pid, 'SIGKILL');
  });
  recordRaising(database, () => {
    needRaise(database);
    hubStore(database).put('tls-anchor', 'replaced');
  });
} else if (action === 'rotate-often') {
  writeFileSync(marker, 'started');
  for (let index = 0; index < 20; index += 1) {
    rotateKey(database);
  }
} else {
  const state = readState(database)!;
  writeState(database, { ...state, count: state.count + 1 });
  database.run('BEGIN IMMEDIATE');
  writeFileSync(marker, 'changed');
  await Bun.sleep(600);
  database.run('COMMIT');
  raiseTrustCount(database);
}
database.close();
