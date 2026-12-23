import type { Database } from 'bun:sqlite';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { beforeEach, expect, onTestFinished, test } from 'vite-plus/test';

import { openDatabase } from '../database/open.js';
import { readKeyFile, storeKeyPath, writeKeyFile } from './key-file.js';
import { failAfterRaisePoint, raisePointNames } from './raise-points.fixture.js';
import { newStoreKey, UnopenedEntryError } from './seal.js';
import {
  confirmRestore,
  needRaise,
  raiseTrustCount,
  readState,
  recordRaising,
  RestoreHoldError,
  StoreKeyMismatchError,
  StoreKeyMissingError,
  writeState,
} from './state.js';
import { hubStore } from './store.js';
import { readTrustFile, trustFilePath } from './trust-file.js';

// The Hub's store through the doors the Hub uses: opening its database, and the store's entries.

// A value with no credential shape, so only the store's own handling keeps it out of the files.
const synthetic = 'seven plain words nobody would redact here';

let folder = '';
let path = '';

beforeEach(() => {
  folder = makeScratchDirectory('hub-store');
  path = join(folder, 'hub.db');
});

function open(): Database {
  const database = openDatabase(path);
  onTestFinished(() => database.close());
  return database;
}

/** Opens the database without the store's check, as the `store` commands do. */
function openUnchecked(): Database {
  const database = openDatabase(path, { create: false, store: 'unchecked' });
  onTestFinished(() => database.close());
  return database;
}

// Raises the trust count as a pairing or a push does, before the change it covers.
const changeTrust = raiseTrustCount;

function count(): number | undefined {
  const file = readTrustFile(trustFilePath(path));
  return file.kind === 'read' ? file.count : undefined;
}

/** Leaves the store as a Hub that died between the two writes of a raise does. */
function dieWhileRaising(database: Database): void {
  const state = readState(database)!;
  writeState(database, { ...state, count: state.count + 1 });
}

/** Copies the database as an operator's backup does, whole and closed. */
function backUp(database: Database, name: string): string {
  const copy = join(folder, name);
  database.run('VACUUM INTO ?', [copy]);
  return copy;
}

/** Replaces the database with `copy`, as a restore does while the Hub is stopped. */
function restore(database: Database, copy: string): void {
  database.close();
  for (const suffix of ['', '-wal', '-shm']) {
    rmSync(`${path}${suffix}`, { force: true });
  }
  copyFileSync(copy, path);
}

const holdOf = (run: () => unknown): string => {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(RestoreHoldError);
    return String(error);
  }
  return 'not held';
};

test('opening a new database makes its store key and trust file, readable only by the Hub', () => {
  open();
  for (const file of [storeKeyPath(path), trustFilePath(path)]) {
    expect(statSync(file).mode & 0o777).toBe(0o600);
  }
  expect(readTrustFile(trustFilePath(path))).toMatchObject({ count: 0, kind: 'read' });
  expect(readdirSync(folder).toSorted()).toEqual([
    'hub.db',
    'hub.db-shm',
    'hub.db-wal',
    'hub.db.store-key',
    'hub.db.trust',
  ]);
});

test('an entry reads back, is replaced, and is removed', () => {
  const store = hubStore(open());
  expect(store.get('tls-anchor')).toBeUndefined();
  store.put('tls-anchor', synthetic);
  expect(store.get('tls-anchor')).toBe(synthetic);
  store.put('tls-anchor', 'another value');
  expect(store.get('tls-anchor')).toBe('another value');
  store.remove('tls-anchor');
  expect(store.get('tls-anchor')).toBeUndefined();
});

test('an entry survives closing the database and opening it again', () => {
  const first = open();
  hubStore(first).put('tls-anchor', synthetic);
  first.close();
  expect(hubStore(open()).get('tls-anchor')).toBe(synthetic);
});

test('a stored value is in no file beside the key: not the database, its log, or a backup', () => {
  const database = open();
  hubStore(database).put('tls-anchor', synthetic);
  hubStore(database).put('tls-anchor', `${synthetic} again`);
  hubStore(database).remove('tls-anchor');
  hubStore(database).put('hub-credential/node-a', synthetic);
  backUp(database, 'backup.db');
  for (const name of readdirSync(folder)) {
    expect(readFileSync(join(folder, name)).includes(synthetic), name).toBe(false);
  }
  database.close();
  for (const name of readdirSync(folder)) {
    expect(readFileSync(join(folder, name)).includes(synthetic), name).toBe(false);
  }
});

test('an entry copied to another name in the database does not open', () => {
  const database = open();
  const store = hubStore(database);
  store.put('hub-credential/node-a', synthetic);
  database.run(
    `INSERT INTO store_entry (name, key_id, nonce, sealed)
     SELECT 'hub-credential/node-b', key_id, nonce, sealed FROM store_entry`,
  );
  expect(() => store.get('hub-credential/node-b')).toThrow(UnopenedEntryError);
  expect(store.get('hub-credential/node-a')).toBe(synthetic);
});

test('a database that records a key stops every open when its key file is gone', () => {
  const database = open();
  hubStore(database).put('tls-anchor', synthetic);
  database.close();
  rmSync(storeKeyPath(path));
  let message = '';
  try {
    openDatabase(path);
  } catch (error) {
    expect(error).toBeInstanceOf(StoreKeyMissingError);
    message = String(error);
  }
  expect(message).toContain('store restore-key');
  expect(message).toContain('store reset');
  // The Hub never makes a second key for a database that already records one.
  expect(existsSync(storeKeyPath(path))).toBe(false);
});

test('a key file with another key stops every open and is left as it is', () => {
  open().close();
  const other = newStoreKey();
  writeKeyFile(storeKeyPath(path), other, process.platform);
  expect(() => openDatabase(path)).toThrow(StoreKeyMismatchError);
  expect(readKeyFile(storeKeyPath(path))?.id).toBe(other.id);
});

test('a database restored from before a change of trust is held', () => {
  const database = open();
  changeTrust(database);
  const copy = backUp(database, 'before.db');
  changeTrust(database);
  restore(database, copy);
  const message = holdOf(() => openDatabase(path));
  expect(message).toContain(
    'from before a pairing, a revocation, an approved SSH route or work this Hub recorded since',
  );
  expect(message).toContain('store confirm-restore');
});

test('a database that was never restored opens again after changes of trust', () => {
  const database = open();
  changeTrust(database);
  changeTrust(database);
  database.close();
  expect(readTrustFile(trustFilePath(path))).toMatchObject({ count: 2 });
  expect(holdOf(() => open())).toBe('not held');
});

test('a Hub with no trust file is held', () => {
  open().close();
  rmSync(trustFilePath(path));
  expect(holdOf(() => openDatabase(path))).toContain('no trust file');
});

test('a Hub that died while it raised its trust count opens again, and holds an earlier copy after its next change', () => {
  const database = open();
  changeTrust(database);
  const copy = backUp(database, 'before.db');
  dieWhileRaising(database);
  database.close();

  const again = open();
  expect(readTrustFile(trustFilePath(path))).toMatchObject({ count: 2 });
  changeTrust(again);
  expect(readTrustFile(trustFilePath(path))).toMatchObject({ count: 3 });
  restore(again, copy);
  expect(holdOf(() => openDatabase(path))).toContain('trust count is below');
});

test('a trust file that cannot be written refuses the change and never locks the Hub out', () => {
  const database = open();
  const attempt = () => {
    changeTrust(database);
    hubStore(database).put('tls-anchor', synthetic);
  };
  chmodSync(folder, 0o500);
  try {
    // As often as the operator tries: the database never gets further ahead than one.
    expect(attempt).toThrow('EACCES');
    expect(attempt).toThrow('EACCES');
  } finally {
    chmodSync(folder, 0o700);
  }
  expect(hubStore(database).get('tls-anchor')).toBeUndefined();
  database.close();
  const again = open();
  changeTrust(again);
  again.close();
  expect(holdOf(() => open())).toBe('not held');
});

test('the trust count is raised before the record that needs it and again with it, and only for one that does', () => {
  const database = open();
  const put = (raises: boolean) =>
    recordRaising(database, () => {
      hubStore(database).put('tls-anchor', synthetic);
      if (raises) {
        // Also from a part of the record that is a transaction of its own.
        recordRaising(database, () => {
          needRaise(database);
        });
      }
      return count();
    });
  expect(put(false)).toBe(0);
  expect(put(true)).toBe(1);
  expect(count()).toBe(2);
  expect(readState(database)?.count).toBe(2);
  expect(() => {
    needRaise(database);
  }).toThrow('recordRaising');
});

test.each(raisePointNames)(
  'a full disk %s fails the change, holds nothing, and lets it be made again',
  (point) => {
    const database = open();
    const put = () => {
      recordRaising(database, () => {
        needRaise(database);
        hubStore(database).put('tls-anchor', synthetic);
      });
    };
    const failure = failAfterRaisePoint(database, point);
    expect(put).toThrow(failure);
    // Only a failure of the last write comes after the record.
    expect(hubStore(database).get('tls-anchor')).toBe(
      point === 'between the record and its file write' ? synthetic : undefined,
    );
    expect(holdOf(() => open())).toBe('not held');
    expect(count()).toBe(readState(database)?.count);
    put();
    expect(hubStore(database).get('tls-anchor')).toBe(synthetic);
    expect(count()).toBe(readState(database)?.count);
    expect(holdOf(() => open())).toBe('not held');
  },
);

test('an open that cannot bring the trust file up says so, and does not name the restore hold', () => {
  // Left open, so that SQLite needs no new file beside the database.
  const database = open();
  dieWhileRaising(database);
  chmodSync(folder, 0o500);
  try {
    expect(() => openDatabase(path)).toThrow('EACCES');
  } finally {
    chmodSync(folder, 0o700);
  }
  expect(holdOf(() => open())).toBe('not held');
  expect(count()).toBe(readState(database)?.count);
});

test('a trust file older than the database is held', () => {
  const database = open();
  changeTrust(database);
  const older = readFileSync(trustFilePath(path));
  changeTrust(database);
  changeTrust(database);
  database.close();
  writeFileSync(trustFilePath(path), older);
  expect(holdOf(() => openDatabase(path))).toContain('trust file is older');
});

test('a trust file that cannot be read is held, not fatal', () => {
  open().close();
  writeFileSync(trustFilePath(path), 'torn');
  expect(holdOf(() => openDatabase(path))).toContain('cannot be read');
});

test('a database that records no key is held when a key file is already beside it', () => {
  writeKeyFile(storeKeyPath(path), newStoreKey(), process.platform);
  expect(holdOf(() => openDatabase(path))).toContain('records no store key');
});

test('a change of trust is refused once the trust file no longer matches', () => {
  const database = open();
  changeTrust(database);
  rmSync(trustFilePath(path));
  expect(() => changeTrust(database)).toThrow(RestoreHoldError);
});

test('confirming a restore ends the hold and starts a new lineage', () => {
  const database = open();
  const before = readTrustFile(trustFilePath(path));
  changeTrust(database);
  const copy = backUp(database, 'before.db');
  changeTrust(database);
  restore(database, copy);
  expect(holdOf(() => openDatabase(path))).not.toBe('not held');

  expect(confirmRestore(openUnchecked())).toEqual({ confirmed: true });
  expect(holdOf(() => open())).toBe('not held');
  const after = readTrustFile(trustFilePath(path));
  expect(after).toMatchObject({ count: 1, kind: 'read' });
  expect(after.kind === 'read' && before.kind === 'read' && after.lineage !== before.lineage).toBe(
    true,
  );
});

test('confirming changes nothing when the Hub is not held', () => {
  open().close();
  const before = readFileSync(trustFilePath(path), 'utf8');
  expect(confirmRestore(openUnchecked())).toEqual({ confirmed: false });
  expect(readFileSync(trustFilePath(path), 'utf8')).toBe(before);
});

test('after a confirmed restore, another old copy with the same count is still held', () => {
  // The Hub pairs to count 1 and is copied, then pairs to 2 and is copied again, then revokes.
  const database = open();
  changeTrust(database);
  const first = backUp(database, 'count-1.db');
  changeTrust(database);
  const second = backUp(database, 'count-2.db');
  changeTrust(database);

  // Restored from the first copy and confirmed, it pairs once more: its count is 2 again.
  restore(database, first);
  expect(confirmRestore(openUnchecked())).toEqual({ confirmed: true });
  const restored = open();
  changeTrust(restored);
  expect(readTrustFile(trustFilePath(path))).toMatchObject({ count: 2 });

  // The second copy also holds count 2, from the lineage before the confirmation.
  restore(restored, second);
  expect(holdOf(() => openDatabase(path))).toContain('from before a confirmed restore');
});

test('confirming adopts the key file beside a database that records no key', () => {
  const key = newStoreKey();
  writeKeyFile(storeKeyPath(path), key, process.platform);
  expect(holdOf(() => openDatabase(path))).not.toBe('not held');
  expect(confirmRestore(openUnchecked())).toEqual({ confirmed: true });
  const store = hubStore(open());
  store.put('tls-anchor', synthetic);
  expect(readKeyFile(storeKeyPath(path))?.id).toBe(key.id);
  expect(store.get('tls-anchor')).toBe(synthetic);
});
