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

import { newRunIdentity, nodeIdentitySchema } from '@handspike/api/identity.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { mockProcess } from '@loomcli/testing';
import { beforeEach, expect, test } from 'vite-plus/test';

import { hub } from '../application.js';
import { nodeReporter, writeCheckout } from '../apply/fixture.js';
import { behindStore } from '../database/behind.js';
import { nodeCredentials } from '../database/credentials.js';
import { hubCredentials } from '../database/hub-credentials.js';
import { openDatabase } from '../database/open.js';
import { pairForTest } from '../database/pairing-fixture.js';
import { newProcedureRunIdentity, procedureStore, runsToEnd } from '../database/procedures.js';
import { releaseStore } from '../database/releases.js';
import { runStore } from '../database/runs.js';
import { recordMissed } from '../rollouts/missed.js';
import { readKeyFile, storeKeyPath } from '../store/key-file.js';
import { nextKeyPath } from '../store/state.js';
import { hubStore } from '../store/store.js';
import { readTrustFile, trustFilePath } from '../store/trust-file.js';

// The `store` commands, run as an operator runs them, on real files in a scratch folder.

const nodeA = nodeIdentitySchema.parse('node-a');
const nodeB = nodeIdentitySchema.parse('node-b');
const at = (minute: number): string => new Date(Date.UTC(2026, 11, 14, 12, minute)).toISOString();
// A value with no credential shape, which only the store's own handling keeps out of its output.
const synthetic = 'nine ordinary words that no pattern would ever redact';

let folder = '';
let path = '';

beforeEach(() => {
  folder = makeScratchDirectory('hub-store-commands');
  path = join(folder, 'hub.db');
});

// A Fleet configuration checkout that declares one Node the Hub never paired.
const anyCheckout = (): string =>
  writeCheckout({ 'fleet/hosts/node-z.yaml': 'name: node-z\nos: debian\n' });

async function run(...argv: string[]) {
  const mock = mockProcess({ argv: [...argv, '--database', path], cwd: folder });
  const code = await hub.run({ process: mock });
  return { code, err: mock.stderr.text, out: mock.stdout.text };
}

const keyText = (): string =>
  Buffer.from(readKeyFile(storeKeyPath(path))?.key ?? []).toString('base64url');

/** A Hub with node-a paired, node-b revoked, and a synthetic entry in its store. */
function seed(): { hubCredential: string } {
  const database = openDatabase(path);
  try {
    const credentials = nodeCredentials(database);
    pairForTest(database, nodeA, at(0));
    pairForTest(database, nodeB, at(1));
    credentials.revoke(nodeB, at(2));
    hubStore(database).put('tls-anchor', synthetic);
    return { hubCredential: hubCredentials(database).get(nodeA) ?? '' };
  } finally {
    database.close();
  }
}

/** Moves the database, alone, to a new folder, as a Hub rebuilt from a copy of it. */
function rebuildFromCopy(): void {
  const rebuilt = makeScratchDirectory('hub-store-rebuilt');
  const opened = openDatabase(path);
  opened.run('VACUUM INTO ?', [join(rebuilt, 'hub.db')]);
  opened.close();
  folder = rebuilt;
  path = join(rebuilt, 'hub.db');
}

test('export-key writes a recovery key only its owner reads, and prints no key', async () => {
  seed();
  const exported = await run('store', 'export-key', 'recovery.key');
  expect(exported.code).toBe(0);
  const recovery = join(folder, 'recovery.key');
  expect(statSync(recovery).mode & 0o777).toBe(0o600);
  expect(readKeyFile(recovery)?.id).toBe(readKeyFile(storeKeyPath(path))?.id);
  expect(exported.out + exported.err).not.toContain(keyText());
  expect(exported.err).toContain(recovery);
});

test('export-key never replaces a file', async () => {
  seed();
  writeFileSync(join(folder, 'taken'), 'mine');
  const refused = await run('store', 'export-key', 'taken');
  expect(refused.code).not.toBe(0);
  expect(refused.err).toContain('already exists');
  expect(readFileSync(join(folder, 'taken'), 'utf8')).toBe('mine');
  expect(refused.out + refused.err).not.toContain(keyText());
});

test('a Hub rebuilt from a database copy and a recovery key opens its store again, after the restore is confirmed', async () => {
  const { hubCredential } = seed();
  const original = folder;
  expect((await run('store', 'export-key', 'recovery.key')).code).toBe(0);
  rebuildFromCopy();
  const checkout = anyCheckout();

  const noKey = await run('node', 'list', '--fleet', checkout);
  expect(noKey.code).not.toBe(0);
  expect(noKey.err).toContain('store restore-key');

  const restored = await run('store', 'restore-key', join(original, 'recovery.key'));
  expect(restored.code).toBe(0);
  expect(restored.out + restored.err).not.toContain(keyText());

  const held = await run('node', 'list', '--fleet', checkout);
  expect(held.code).not.toBe(0);
  expect(held.err).toContain('restore hold');
  expect(held.err).toContain('store confirm-restore');

  const confirmed = await run('store', 'confirm-restore');
  expect(confirmed.code).toBe(0);
  expect(confirmed.err).toContain(`node-a: paired at ${at(0)}.`);
  expect(confirmed.err).toContain(`node-b: revoked at ${at(2)}.`);
  // Pairing needs a running Hub, so it comes after the start.
  expect(confirmed.err).toMatch(
    /Before the Hub starts, revoke each Node that was revoked or paired again .*\n\s*Once the Hub runs, pair again each Node .* recover each network hold .* then plan every Node again/u,
  );
  expect(JSON.parse(confirmed.out)).toEqual([
    { node: 'node-a', pairedAt: at(0), pairing: 'paired', revokedAt: null },
    { node: 'node-b', pairedAt: at(1), pairing: 'revoked', revokedAt: at(2) },
  ]);

  expect((await run('node', 'list', '--fleet', checkout)).code).toBe(0);
  const database = openDatabase(path);
  try {
    expect(hubCredentials(database).get(nodeA)).toBe(hubCredential);
    expect(hubStore(database).get('tls-anchor')).toBe(synthetic);
  } finally {
    database.close();
  }
});

test('restore-key refuses while a key file is in place, and refuses a key that is not the database’s', async () => {
  seed();
  expect((await run('store', 'export-key', 'recovery.key')).code).toBe(0);
  const inPlace = await run('store', 'restore-key', 'recovery.key');
  expect(inPlace.code).not.toBe(0);
  expect(inPlace.err).toContain('is in place');

  // Another Hub's recovery key, offered to this one.
  const other = makeScratchDirectory('hub-store-other');
  openDatabase(join(other, 'hub.db')).close();
  rmSync(storeKeyPath(path));
  const wrong = await run('store', 'restore-key', storeKeyPath(join(other, 'hub.db')));
  expect(wrong.code).not.toBe(0);
  expect(wrong.err).toContain('not the key this database');
  expect(existsSync(storeKeyPath(path))).toBe(false);

  const missing = await run('store', 'restore-key', 'no-such-file');
  expect(missing.code).not.toBe(0);
  expect(missing.err).toContain('No recovery key at');
});

test('restore-key reads the recovery key as it is, and leaves the mode of the file it is given alone', async () => {
  seed();
  expect((await run('store', 'export-key', 'recovery.key')).code).toBe(0);
  // The owner's copy, as a read-only volume or another account's folder would hold it.
  const kept = join(folder, 'kept.key');
  copyFileSync(join(folder, 'recovery.key'), kept);
  chmodSync(kept, 0o444);
  writeFileSync(join(folder, 'notes.txt'), 'not a key', { mode: 0o644 });
  rmSync(storeKeyPath(path));

  const wrong = await run('store', 'restore-key', 'notes.txt');
  expect(wrong.code).not.toBe(0);
  expect(wrong.err).toContain('The recovery key');
  expect(wrong.err).toContain('store export-key');
  expect(wrong.err).not.toContain('not a key');
  expect(statSync(join(folder, 'notes.txt')).mode & 0o777).toBe(0o644);

  const restored = await run('store', 'restore-key', 'kept.key');
  expect(restored.code, restored.err).toBe(0);
  expect(statSync(kept).mode & 0o777).toBe(0o444);
  expect(statSync(storeKeyPath(path)).mode & 0o777).toBe(0o600);
});

test('export-key to a place it cannot write refuses with a sentence, and leaves no partial file', async () => {
  seed();
  const refused = await run('store', 'export-key', 'no-such-folder/recovery.key');
  expect(refused.code).not.toBe(0);
  expect(refused.err).toContain('could not be written');
  expect(refused.err).toContain('ENOENT');
  expect(refused.err).not.toContain('UNHANDLED');
  expect(refused.out + refused.err).not.toContain(keyText());
  expect(readdirSync(folder).filter((name) => name.includes('partial'))).toEqual([]);
});

test('rotate-key encrypts every entry under a new key, and an earlier recovery key opens nothing', async () => {
  const { hubCredential } = seed();
  expect((await run('store', 'export-key', 'before.key')).code).toBe(0);
  const before = readKeyFile(storeKeyPath(path))?.id;
  const trust = readFileSync(trustFilePath(path), 'utf8');

  const rotated = await run('store', 'rotate-key');
  expect(rotated.code).toBe(0);
  expect(rotated.out + rotated.err).not.toContain(keyText());
  expect(readKeyFile(storeKeyPath(path))?.id).not.toBe(before);
  expect(existsSync(nextKeyPath(path))).toBe(false);
  expect(readFileSync(trustFilePath(path), 'utf8')).toBe(trust);

  const database = openDatabase(path);
  try {
    expect(hubCredentials(database).get(nodeA)).toBe(hubCredential);
    expect(hubStore(database).get('tls-anchor')).toBe(synthetic);
  } finally {
    database.close();
  }

  rmSync(storeKeyPath(path));
  const stale = await run('store', 'restore-key', 'before.key');
  expect(stale.code).not.toBe(0);
  expect(stale.err).toContain('from before a rotation');
});

test('a Hub that holds the old key reads its entries after another process rotates', async () => {
  const { hubCredential } = seed();
  const running = openDatabase(path);
  try {
    expect(hubCredentials(running).get(nodeA)).toBe(hubCredential);
    expect((await run('store', 'rotate-key')).code).toBe(0);
    expect(hubCredentials(running).get(nodeA)).toBe(hubCredential);
    hubStore(running).put('tls-anchor', 'written after the rotation');
  } finally {
    running.close();
  }
  const database = openDatabase(path);
  try {
    expect(hubStore(database).get('tls-anchor')).toBe('written after the rotation');
  } finally {
    database.close();
  }
});

test('rotate-key refuses in the restore hold and leaves the hold in place', async () => {
  seed();
  rmSync(trustFilePath(path));
  const before = readKeyFile(storeKeyPath(path))?.id;
  const refused = await run('store', 'rotate-key');
  expect(refused.code).not.toBe(0);
  expect(refused.err).toContain('restore hold');
  expect(readKeyFile(storeKeyPath(path))?.id).toBe(before);
  expect((await run('node', 'list', '--fleet', anyCheckout())).err).toContain('restore hold');
});

test('rotate-key refuses a database that records no key beside a key file, so it cannot end that hold', async () => {
  // A database from before the store existed, restored beside the key file of the upgraded Hub.
  seed();
  const kept = readFileSync(storeKeyPath(path));
  for (const suffix of ['', '-wal', '-shm', '.trust']) {
    rmSync(`${path}${suffix}`, { force: true });
  }
  const refused = await run('store', 'rotate-key');
  // No database is there yet: the Hub makes it at its next start, beside the key file.
  expect(refused.code).not.toBe(0);
  writeFileSync(storeKeyPath(path), kept);
  const serve = await run('serve', '--listen', '127.0.0.1:0');
  expect(serve.code).not.toBe(0);
  expect(serve.err).toContain('records no store key');
  const again = await run('store', 'rotate-key');
  expect(again.code).not.toBe(0);
  expect(again.err).toContain('restore hold');
  expect(readFileSync(storeKeyPath(path)).equals(kept)).toBe(true);
});

test('reset asks for --yes, refuses while a key file is in place, and then leaves each Node to be paired again', async () => {
  seed();
  const unasked = await run('store', 'reset');
  expect(unasked.code).not.toBe(0);
  expect(unasked.err).toContain('--yes');

  const inPlace = await run('store', 'reset', '--yes');
  expect(inPlace.code).not.toBe(0);
  expect(inPlace.err).toContain('is in place');

  rmSync(storeKeyPath(path));
  const reset = await run('store', 'reset', '--yes');
  expect(reset.code).toBe(0);

  // The trust file still matches, so this Hub is not held; a rebuilt one would be.
  const listed = await run('node', 'list', '--fleet', anyCheckout());
  expect(listed.code).toBe(0);
  expect(listed.err).toContain('node-a: not declared, to pair again');
  const database = openDatabase(path);
  try {
    expect(hubCredentials(database).get(nodeA)).toBeUndefined();
    expect(hubStore(database).get('tls-anchor')).toBeUndefined();
  } finally {
    database.close();
  }
});

test('a Hub rebuilt with no recovery key is reset, then held until the restore is confirmed', async () => {
  seed();
  rebuildFromCopy();
  expect((await run('store', 'reset', '--yes')).code).toBe(0);
  const held = await run('node', 'list', '--fleet', anyCheckout());
  expect(held.code).not.toBe(0);
  expect(held.err).toContain('restore hold');
  const confirmed = await run('store', 'confirm-restore');
  expect(confirmed.code).toBe(0);
  expect(confirmed.err).toContain('node-a: paired at');
  expect(confirmed.err).toContain('with no Hub credential');
  expect((await run('node', 'list', '--fleet', anyCheckout())).code).toBe(0);
});

test('confirm-restore stops a procedure and a rollback that the copy says still run, so nothing of it runs again', async () => {
  seed();
  const procedure = newProcedureRunIdentity();
  const before = openDatabase(path);
  procedureStore(before).record(
    {
      digest: 'd'.repeat(64),
      from: undefined,
      identity: procedure,
      inputs: {},
      onFailure: 'stop',
      procedure: 'update',
      stages: [{ name: 'only', nodes: [{ node: nodeA, steps: [] }] }],
    },
    at(3),
  );
  // A run that the copy says is still going, whose Agent is told to start no more of it.
  const reporter = nodeReporter(before, nodeA, () => at(3));
  reporter.report();
  const sent = newRunIdentity();
  const place = { run: procedure, stage: 0 };
  runStore(before).recordPending(nodeA, sent, reporter.log, [], at(3), false, [], place);
  const rollback = newProcedureRunIdentity();
  const digest = 'd'.repeat(64);
  procedureStore(before).recordRollback(
    { attempt: procedure, digest, identity: rollback, stages: [] },
    at(4),
  );
  before.close();
  rmSync(trustFilePath(path));
  const confirmed = await run('store', 'confirm-restore');
  expect(confirmed.code).toBe(0);
  const database = openDatabase(path);
  try {
    expect(procedureStore(database).running()).toEqual([]);
    expect(procedureStore(database).getRollback(rollback)?.state).toBe('stopped');
    expect(procedureStore(database).get(procedure)?.reason).toContain('restored from a copy');
    expect(procedureStore(database).unsettled(nodeA)).toBe(sent);
    expect(runsToEnd(database)(nodeA)).toEqual([sent]);
  } finally {
    database.close();
  }
});

test('confirm-restore ends what the copy says a Node is owed, names it, and says what to do next', async () => {
  seed();
  const before = openDatabase(path);
  const work = { owed: ['files.file:~/a'], staged: [] };
  behindStore(before).mark(nodeA, 'held', 'Held.', undefined, at(3), false, work);
  const missed = { procedure: 'update', stage: 'last' };
  recordMissed(before, nodeA, missed, 'unreached', at(4));
  procedureStore(before).record(
    {
      digest: 'd'.repeat(64),
      from: undefined,
      identity: newProcedureRunIdentity(),
      inputs: {},
      onFailure: 'stop',
      procedure: 'update',
      stages: [{ name: 'last', nodes: [{ node: nodeA, steps: [] }] }],
    },
    at(5),
  );
  before.close();
  rmSync(trustFilePath(path));

  const confirmed = await run('store', 'confirm-restore');
  expect(confirmed.code).toBe(0);
  expect(confirmed.err).toContain('Stopped update');
  expect(confirmed.err).toContain('no longer behind: node-a');
  expect(confirmed.err).toContain('handspike-hub node plan');
  const database = openDatabase(path);
  try {
    expect(behindStore(database).get(nodeA)).toBeUndefined();
    expect(releaseStore(database).missed(nodeA)).toEqual([]);
  } finally {
    database.close();
  }
});

test('confirm-restore on a Hub that is not held changes nothing', async () => {
  seed();
  const trust = readFileSync(trustFilePath(path), 'utf8');
  const confirmed = await run('store', 'confirm-restore');
  expect(confirmed.code).toBe(0);
  expect(confirmed.err).toContain('not in the restore hold');
  expect(readFileSync(trustFilePath(path), 'utf8')).toBe(trust);
});

test('a rotation that stopped before its transaction committed is undone by the next open', () => {
  seed();
  const current = readKeyFile(storeKeyPath(path))?.id;
  // The new key was written beside the old one, and the process died before it committed.
  const other = makeScratchDirectory('hub-store-other');
  openDatabase(join(other, 'hub.db')).close();
  copyFileSync(storeKeyPath(join(other, 'hub.db')), nextKeyPath(path));
  const database = openDatabase(path);
  try {
    expect(existsSync(nextKeyPath(path))).toBe(false);
    expect(readKeyFile(storeKeyPath(path))?.id).toBe(current);
    expect(hubStore(database).get('tls-anchor')).toBe(synthetic);
  } finally {
    database.close();
  }
});

test('a rotation that committed and stopped before the new key took its place is finished by the next open', async () => {
  seed();
  const old = readFileSync(storeKeyPath(path));
  // A Hub that is running through the rotation, holding the old key.
  const running = openDatabase(path);
  try {
    expect((await run('store', 'rotate-key')).code).toBe(0);
    const rotated = readKeyFile(storeKeyPath(path))?.id;
    // The files as they are between the commit and the rename: the old key in place, the new
    // key beside it, and the database recording the new one.
    copyFileSync(storeKeyPath(path), nextKeyPath(path));
    writeFileSync(storeKeyPath(path), old);

    expect(hubStore(running).get('tls-anchor')).toBe(synthetic);

    const database = openDatabase(path);
    try {
      expect(existsSync(nextKeyPath(path))).toBe(false);
      expect(readKeyFile(storeKeyPath(path))?.id).toBe(rotated);
      expect(hubStore(database).get('tls-anchor')).toBe(synthetic);
    } finally {
      database.close();
    }
  } finally {
    running.close();
  }
});

test('no store command prints a stored value or the store key', async () => {
  seed();
  const outputs = [
    await run('store', 'export-key', 'one.key'),
    await run('store', 'rotate-key'),
    await run('store', 'export-key', 'two.key'),
    await run('store', 'confirm-restore'),
    await run('store', 'reset', '--yes'),
    await run('store', 'restore-key', 'one.key'),
  ];
  const printed = outputs.map((output) => output.out + output.err).join('\n');
  expect(printed).not.toContain(synthetic);
  expect(printed).not.toContain(keyText());
  for (const file of ['one.key', 'two.key']) {
    const key = Buffer.from(readKeyFile(join(folder, file))?.key ?? []).toString('base64url');
    expect(printed).not.toContain(key);
  }
  expect(readTrustFile(trustFilePath(path)).kind).toBe('read');
});
