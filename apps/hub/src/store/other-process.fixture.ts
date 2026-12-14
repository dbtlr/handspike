// A second Hub process for `processes.test.ts`, run with Bun: it changes the store of the database
// it is given while the test's own process opens the same database.
//
//   bun other-process.fixture.ts <database> <action> <marker>
//
// `pair-slowly` raises the trust count, as a pairing does, and waits before it commits.
// `pair-often` raises it five times, each in its own transaction. `rotate-slowly` rotates the
// store key and waits before it commits. Each writes <marker> once its change is under way.

import { writeFileSync } from 'node:fs';

import { openDatabase } from '../database/open.js';
import { rotateKey } from './keys.js';
import { hubStore } from './store.js';

const [path = '', action = '', marker = ''] = Bun.argv.slice(2);
const database = openDatabase(path);
const store = hubStore(database);

if (action === 'pair-often') {
  writeFileSync(marker, 'started');
  for (let index = 0; index < 5; index += 1) {
    database.transaction(() => store.raiseTrustCount()).immediate();
  }
} else {
  database.run('BEGIN IMMEDIATE');
  if (action === 'pair-slowly') {
    store.raiseTrustCount();
  } else {
    rotateKey(database);
  }
  writeFileSync(marker, 'changed');
  await Bun.sleep(600);
  database.run('COMMIT');
}
database.close();
