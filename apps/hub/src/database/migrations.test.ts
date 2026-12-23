import { Database } from 'bun:sqlite';
import { join } from 'node:path';

import { newRunIdentity, nodeIdentitySchema } from '@handspike/api/identity.js';
import { migrate, userVersion } from '@handspike/service/migrations.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { afterEach, beforeEach, expect, test } from 'vite-plus/test';

import { nodeReporter } from '../apply/fixture.js';
import { readActivity } from './activity.js';
import { attemptToContinue, stepsInPlace } from './attempts.js';
import { behindStore } from './behind.js';
import { nodeCredentials } from './credentials.js';
import { migrations } from './migrations.js';
import { networkHold } from './network-hold.js';
import { openDatabase } from './open.js';
import { newProcedureRunIdentity, procedureStore } from './procedures.js';
import { runStore } from './runs.js';
import { stateShiftLog } from './stores.js';

let directory = '';
let database: Database;

beforeEach(() => {
  directory = makeScratchDirectory('hub-migrations');
  database = new Database(join(directory, 'hub.db'), { create: true, strict: true });
});

afterEach(() => {
  database.close();
});

test('each migration number equals its position', () => {
  expect(migrations.map((migration) => migration.number)).toEqual(
    migrations.map((_, index) => index + 1),
  );
});

test('a fresh database migrates to the latest version', () => {
  expect(migrate(database, migrations)).toEqual([
    1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26,
    27, 28,
  ]);
  expect(userVersion(database)).toBe(migrations.length);
  const tables = database
    .query("SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name")
    .all();
  expect(tables).toEqual([
    { name: 'access_route' },
    { name: 'activity' },
    { name: 'agent_connection' },
    { name: 'answered_place' },
    { name: 'credential' },
    { name: 'gap' },
    { name: 'hub_run' },
    { name: 'hub_run_operation' },
    { name: 'network_hold' },
    { name: 'node' },
    { name: 'node_behind' },
    { name: 'node_drift' },
    { name: 'node_drift_thing' },
    { name: 'node_inventory' },
    { name: 'node_log' },
    { name: 'node_report' },
    { name: 'node_retired_thing' },
    { name: 'node_state' },
    { name: 'node_target' },
    { name: 'node_update' },
    { name: 'owed_rebuild' },
    { name: 'pairing_request' },
    { name: 'procedure_missed' },
    { name: 'procedure_release' },
    { name: 'procedure_release_text' },
    { name: 'procedure_run' },
    { name: 'procedure_stage' },
    { name: 'procedure_stage_node' },
    { name: 'run' },
    { name: 'run_operation' },
    { name: 'spent_code' },
    { name: 'sqlite_sequence' },
    { name: 'ssh_route' },
    { name: 'state_shift' },
    { name: 'store_entry' },
    { name: 'store_state' },
    { name: 'update_attempt' },
  ]);
});

const t = (offsetMs: number): string =>
  new Date(Date.UTC(2026, 11, 1, 12) + offsetMs).toISOString();

// A database at migration 2 holding what that schema allowed: state-shift entries without a
// digest, and a Node state observed by the Agent's clock. Nothing ever wrote these rows, but the
// migration must carry them.
function databaseWithRowsAtMigration2(): void {
  migrate(database, migrations.slice(0, 2));
  database.run(`INSERT INTO node_state VALUES ('node-a', '{"a":1}', ?, ?)`, [t(0), t(1)]);
  const insert = database.query(
    `INSERT INTO state_shift (node, log, sequence, occurred_at, recorded_at, kind, payload, arrival)
     VALUES (?, ?, ?, ?, ?, 'changed', '{}', ?)`,
  );
  insert.run('node-a', 'log-2', 1, t(0), t(30), 1);
  insert.run('node-a', 'log-1', 1, t(0), t(10), 2);
  insert.run('node-a', 'log-2', 2, t(0), t(40), 3);
  insert.run('node-b', 'log-1', 1, t(0), t(20), 4);
}

test('migration 3 keeps every entry, without a digest, and records each log as heard before reports', () => {
  databaseWithRowsAtMigration2();
  expect(migrate(database, migrations)).toEqual([
    3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28,
  ]);
  expect(
    database.query('SELECT node, log, sequence, digest FROM state_shift ORDER BY arrival').all(),
  ).toEqual([
    { digest: null, log: 'log-2', node: 'node-a', sequence: 1 },
    { digest: null, log: 'log-1', node: 'node-a', sequence: 1 },
    { digest: null, log: 'log-2', node: 'node-a', sequence: 2 },
    { digest: null, log: 'log-1', node: 'node-b', sequence: 1 },
  ]);
  expect(
    database
      .query('SELECT node, log, created_at, origin, heard_at, heard FROM node_log ORDER BY heard')
      .all(),
  ).toEqual([
    { created_at: null, heard: 1, heard_at: t(30), log: 'log-2', node: 'node-a', origin: null },
    { created_at: null, heard: 2, heard_at: t(10), log: 'log-1', node: 'node-a', origin: null },
    { created_at: null, heard: 3, heard_at: t(20), log: 'log-1', node: 'node-b', origin: null },
  ]);
});

test('migration 3 gives each Node an empty state over the log it heard last', () => {
  databaseWithRowsAtMigration2();
  migrate(database, migrations);
  expect(database.query('SELECT * FROM node_state ORDER BY node').all()).toEqual([
    { log: 'log-1', node: 'node-a', sequence: null, state: '{}' },
    { log: 'log-1', node: 'node-b', sequence: null, state: '{}' },
  ]);
});

test('after migration 3, an entry without a digest is refused', () => {
  migrate(database, migrations);
  expect(() =>
    database.run(
      `INSERT INTO state_shift (node, log, sequence, occurred_at, recorded_at, kind, payload, arrival, digest)
       VALUES ('node-a', 'log-1', 1, ?, ?, 'observed', '{}', 1, NULL)`,
      [t(0), t(0)],
    ),
  ).toThrow('digest');
});

test('migration 4 keeps every paired Node, with no Agent address', () => {
  migrate(database, migrations.slice(0, 3));
  database.run(`INSERT INTO node (identity, paired_at, revoked_at) VALUES ('node-a', ?, NULL)`, [
    t(0),
  ]);
  expect(migrate(database, migrations.slice(0, 4))).toEqual([4]);
  expect(database.query('SELECT identity, agent_origin FROM node').all()).toEqual([
    { agent_origin: null, identity: 'node-a' },
  ]);
});

test('after migration 5, a Hub run operation refuses detail while it is pending', () => {
  migrate(database, migrations);
  database.run(
    `INSERT INTO hub_run (identity, node, recorded_at, recorded) VALUES ('r', 'node-a', ?, 1)`,
    [t(0)],
  );
  expect(() =>
    database.run(
      `INSERT INTO hub_run_operation (run, position, operation, formula, formula_version, requires,
         attended, barrier, login, account, status, detail, status_at)
       VALUES ('r', 0, 'o', 'access.account', 1, '[]', 1, 0, 'bootstrap', 'root', 'pending', 'x', ?)`,
      [t(0)],
    ),
  ).toThrow('CHECK');
});

test('migration 6 adds the Node facts to a report row held before it, as NULL', () => {
  migrate(database, migrations.slice(0, 5));
  database.run(
    `INSERT INTO node_report (node, heard_at, instance, agent_version, interval_seconds, formulas, completed_attempts)
     VALUES ('node-a', '2026-12-01T12:00:00.000Z', 'i', '0.1.0', 900, '[]', '[]')`,
  );
  expect(migrate(database, migrations)).toEqual([
    6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28,
  ]);
  expect(database.query('SELECT home, platform FROM node_report').all()).toEqual([
    { home: null, platform: null },
  ]);
});

test('after migration 6, the database refuses a home folder that is not absolute, and takes `/`', () => {
  migrate(database, migrations);
  const insert = (home: string) =>
    database.run(
      `INSERT INTO node_report (node, heard_at, instance, agent_version, interval_seconds, formulas, completed_attempts, home, platform)
       VALUES ('node-a', '2026-12-01T12:00:00.000Z', 'i', '0.1.0', 900, '[]', '[]', ?, 'linux')`,
      [home],
    );
  expect(() => insert('user')).toThrow('CHECK');
  expect(() => insert('')).toThrow('CHECK');
  expect(() => insert('/')).not.toThrow();
});

test("after migration 8, a Node's latest runs are read newest first from an index, with no sort", () => {
  migrate(database, migrations);
  const plan = database
    .query<{ detail: string }, [string, number]>(
      'EXPLAIN QUERY PLAN SELECT identity FROM run WHERE node = ? ORDER BY recorded DESC LIMIT ?',
    )
    .all('node-a', 10)
    .map((row) => row.detail);
  expect(plan).toEqual(['SEARCH run USING INDEX run_in_recorded_order (node=?)']);
});

test('after migration 9, a drifted thing refuses an outcome the Agent does not report', () => {
  migrate(database, migrations);
  database.run(
    "INSERT INTO node_drift (node, heard_at, checked_at, omitted) VALUES ('node-a', '2026-12-08T12:00:00.000Z', '2026-12-08T11:59:00.000Z', 0)",
  );
  const insert = (outcome: string) =>
    database.run(
      `INSERT INTO node_drift_thing (node, thing, formula, formula_version, outcome, detail, since, heard_at)
       VALUES ('node-a', 'files.file:a', 'files.file', 2, '${outcome}', 'differs', '2026-12-08T11:00:00.000Z', '2026-12-08T12:00:00.000Z')`,
    );
  expect(() => insert('gone')).toThrow('CHECK');
  expect(() => insert('drifted')).not.toThrow();
});

test('after migration 10, a drifted thing refuses a reason the Hub does not plan from', () => {
  migrate(database, migrations);
  database.run(
    "INSERT INTO node_drift (node, heard_at, checked_at, omitted) VALUES ('node-a', '2026-12-08T12:00:00.000Z', '2026-12-08T11:59:00.000Z', 0)",
  );
  const insert = (reason: string) =>
    database.run(
      `INSERT INTO node_drift_thing (node, thing, formula, formula_version, outcome, detail, since, heard_at, reason)
       VALUES ('node-a', 'files.file:a', 'files.file', 2, 'unchecked', 'x', '2026-12-08T11:00:00.000Z', '2026-12-08T12:00:00.000Z', ${reason})`,
    );
  expect(() => insert("'other'")).toThrow('CHECK');
  expect(() => insert("'formula-version-lost'")).not.toThrow();
});

const hash = (digit: string): string => digit.repeat(64);

// A database at migration 15 holding a pairing a bundle made for node-a: the hashes of its Agent
// and CLI credentials, its Hub credential as a store entry, another store entry, a report, and a
// trust count.
function databaseWithABundlePairingAtMigration15(): void {
  migrate(database, migrations.slice(0, 15));
  database.run(
    `INSERT INTO node (identity, paired_at, revoked_at, agent_origin) VALUES ('node-a', ?, NULL, NULL)`,
    [t(0)],
  );
  database.run(
    `INSERT INTO credential (hash, node, kind, issued_at) VALUES (?, 'node-a', 'agent', ?)`,
    [hash('a'), t(0)],
  );
  database.run(
    `INSERT INTO credential (hash, node, kind, issued_at) VALUES (?, 'node-a', 'cli', ?)`,
    [hash('b'), t(0)],
  );
  const entry = database.query(
    'INSERT INTO store_entry (name, key_id, nonce, sealed) VALUES (?, ?, ?, ?)',
  );
  entry.run('hub-credential/node-a', 'k', new Uint8Array(12), new Uint8Array(16));
  entry.run('tls-anchor', 'k', new Uint8Array(12), new Uint8Array(16));
  database.run(
    `INSERT INTO store_state (id, key_id, lineage, trust_count) VALUES (1, 'k', 'l', 7)`,
  );
  database.run(
    `INSERT INTO node_report (node, heard_at, instance, agent_version, interval_seconds, formulas, completed_attempts)
     VALUES ('node-a', ?, 'i', '0.1.0', 900, '[]', '[]')`,
    [t(1)],
  );
}

test('migration 16 ends every pairing a bundle made, keeping each Node, its history, and the trust count', () => {
  databaseWithABundlePairingAtMigration15();
  expect(migrate(database, migrations)).toEqual([
    16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28,
  ]);
  expect(database.query('SELECT * FROM credential').all()).toEqual([]);
  expect(database.query('SELECT name FROM store_entry ORDER BY name').all()).toEqual([
    { name: 'tls-anchor' },
  ]);
  expect(database.query('SELECT identity FROM node').all()).toEqual([{ identity: 'node-a' }]);
  expect(database.query('SELECT node FROM node_report').all()).toEqual([{ node: 'node-a' }]);
  expect(database.query('SELECT trust_count FROM store_state').all()).toEqual([{ trust_count: 7 }]);
});

// A database at migration 16 holding a Node paired with an Agent address, a revoked Node, a Node
// to pair again, and a pending pairing request.
function databaseWithNodesAtMigration16(): void {
  migrate(database, migrations.slice(0, 16));
  const node = database.query(
    'INSERT INTO node (identity, paired_at, revoked_at, agent_origin) VALUES (?, ?, ?, ?)',
  );
  node.run('node-a', t(0), null, 'http://node-a.example.com:7421');
  node.run('node-b', t(1), t(2), null);
  node.run('node-c', t(3), null, 'https://node-c.example.com');
  const credential = database.query(
    'INSERT INTO credential (hash, node, kind, issued_at) VALUES (?, ?, ?, ?)',
  );
  credential.run(hash('a'), 'node-a', 'agent', t(0));
  credential.run(hash('b'), 'node-a', 'cli', t(0));
  database.run(
    `INSERT INTO pairing_request (signature, node, agent_credential_sha256, cli_credential_sha256,
       arrived_at, expires_at, state)
     VALUES (?, 'node-d', ?, ?, ?, ?, 'pending')`,
    [hash('c'), hash('d'), hash('e'), t(4), t(5)],
  );
}

test('migration 17 drops the Agent address of every Node, keeping every row and every other column', () => {
  databaseWithNodesAtMigration16();
  expect(migrate(database, migrations)).toEqual([17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28]);
  expect(
    database
      .query<{ name: string }, []>("SELECT name FROM pragma_table_info('node')")
      .all()
      .map((column) => column.name),
  ).toEqual(['identity', 'paired_at', 'revoked_at']);
  expect(database.query('SELECT * FROM node ORDER BY identity').all()).toEqual([
    { identity: 'node-a', paired_at: t(0), revoked_at: null },
    { identity: 'node-b', paired_at: t(1), revoked_at: t(2) },
    { identity: 'node-c', paired_at: t(3), revoked_at: null },
  ]);
  expect(database.query('SELECT hash, node, kind FROM credential ORDER BY hash').all()).toEqual([
    { hash: hash('a'), kind: 'agent', node: 'node-a' },
    { hash: hash('b'), kind: 'cli', node: 'node-a' },
  ]);
  expect(database.query('SELECT number, node, state FROM pairing_request').all()).toEqual([
    { node: 'node-d', number: 1, state: 'pending' },
  ]);
  expect(database.query('PRAGMA foreign_key_check').all()).toEqual([]);
  expect(database.query('PRAGMA integrity_check').all()).toEqual([{ integrity_check: 'ok' }]);
});

test('the Hub opens a database that held Agent addresses, and reads each Node', () => {
  databaseWithNodesAtMigration16();
  database.close();
  const opened = openDatabase(join(directory, 'hub.db'));
  try {
    expect(userVersion(opened)).toBe(28);
    expect(nodeCredentials(opened).node(nodeIdentitySchema.parse('node-a'))).toMatchObject({
      pairedAt: t(0),
      revokedAt: undefined,
    });
  } finally {
    opened.close();
  }
  database = new Database(':memory:');
});

test('after migration 16, an approved pairing request holds its hash and proof, and a pending one neither', () => {
  migrate(database, migrations);
  const insert = (state: string, ended: string | null, approved: string | null) =>
    database.run(
      `INSERT INTO pairing_request (signature, node, agent_credential_sha256, cli_credential_sha256,
         arrived_at, expires_at, state, ended_at, hub_credential_sha256, proof)
       VALUES (?, 'node-a', ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        'c'.repeat(63) + state.length.toString(16),
        'a'.repeat(64),
        'b'.repeat(64),
        t(0),
        t(1),
        state,
        ended,
        approved,
        approved,
      ],
    );
  expect(() => insert('pending', null, 'd'.repeat(64))).toThrow('CHECK');
  expect(() => insert('approved', t(1), null)).toThrow('CHECK');
  expect(() => insert('refused', null, null)).toThrow('CHECK');
  expect(() => insert('approved', t(1), 'd'.repeat(64))).not.toThrow();
  expect(() => insert('pending', null, null)).not.toThrow();
});

test('migration 18 preserves a reported log and resumes from its digest without inventing earlier activity', () => {
  migrate(database, migrations.slice(0, 17));
  const node = nodeIdentitySchema.parse('node-a');
  // The recorder writes a column of a later migration, which stands in only while it records here.
  database.run('ALTER TABLE run_operation ADD COLUMN apply_started INTEGER');
  const reporter = nodeReporter(database, node);
  reporter.report();
  database.run('ALTER TABLE run_operation DROP COLUMN apply_started');
  const previous = stateShiftLog(database).list(node);
  expect(previous.length).toBeGreaterThan(0);
  expect(migrate(database, migrations)).toEqual([18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28]);
  expect(stateShiftLog(database).list(node)).toEqual(previous);
  expect(readActivity(database, node)).toEqual([]);
  const { answer } = reporter.report({
    extra: [
      {
        kind: 'activity',
        payload: { event: 'held', reason: 'needs sudo', subject: 'packages.item:apt:tool' },
      },
    ],
  });
  expect(answer).toMatchObject({ last: { sequence: previous.length + 1 }, outcome: 'recorded' });
  expect(readActivity(database, node)).toMatchObject([{ event: 'held', log: reporter.log }]);
});

test('the audit refuses updates, replacements and deletes like the state-shift log', () => {
  migrate(database, migrations);
  const node = nodeIdentitySchema.parse('node-a');
  nodeReporter(database, node).report({
    extra: [
      {
        kind: 'activity',
        payload: { event: 'started', reason: 'approved update', subject: 'packages.item:apt:tool' },
      },
    ],
  });
  expect(() => database.run("UPDATE activity SET event = 'completed'")).toThrow('append-only');
  expect(() => database.run('INSERT OR REPLACE INTO activity SELECT * FROM activity')).toThrow(
    'append-only',
  );
  expect(() => database.run('DELETE FROM activity')).toThrow('append-only');
  expect(readActivity(database, node)).toMatchObject([{ event: 'started' }]);
});

test('migration 19 keeps audit positions and appends job evidence after existing activity', () => {
  migrate(database, migrations.slice(0, 18));
  const node = nodeIdentitySchema.parse('node-a');
  database.run(
    `INSERT INTO activity (position, node, source, subject, event, occurred_at, recorded_at, evidence)
     VALUES (1, ?, 'agent', 'packages.item:apt:tool', 'held', ?, ?, '{"reason":"needs sudo"}')`,
    [node, t(0), t(0)],
  );
  const prior = readActivity(database, node);
  expect(migrate(database, migrations)).toEqual([19, 20, 21, 22, 23, 24, 25, 26, 27, 28]);
  const reporter = nodeReporter(database, node);
  reporter.report({
    extra: [
      {
        kind: 'occurrence',
        payload: { event: 'missed', installation: 'first', name: 'backup', scheduledAt: t(0) },
      },
    ],
  });
  const audit = readActivity(database, node);
  expect(audit.slice(0, 1)).toEqual(prior);
  expect(audit[1]).toMatchObject({ event: 'missed', position: 2, source: 'job' });
});

test('migration 24 keeps a Node that was behind owed whatever a stage comes to hold', () => {
  migrate(database, migrations.slice(0, 22));
  const node = nodeIdentitySchema.parse('node-a');
  database.run(
    `INSERT INTO node_behind (node, reason, detail, since, recorded_at)
     VALUES (?, 'unreached', 'The Agent did not answer.', ?, ?)`,
    [node, t(0), t(0)],
  );
  migrate(database, migrations);
  const behind = behindStore(database);
  expect(behind.owes(node, ['files.file:~/tool'])).toBe(true);
  behind.mark(node, 'held', 'Held.', undefined, t(1), false, { owed: [], staged: [] });
  expect(behind.owes(node, ['files.file:~/tool'])).toBe(false);
});

test('migration 25 keeps each procedure run readable, as an ended attempt of its own', () => {
  migrate(database, migrations.slice(0, 24));
  const runs = [newProcedureRunIdentity(), newProcedureRunIdentity()];
  for (const [index, run] of runs.entries()) {
    database.run(
      `INSERT INTO procedure_run (identity, recorded, procedure, digest, inputs, state, reason,
         started_at, ended_at)
       VALUES (?, ?, 'update', ?, '{"version":"2.4.0"}', 'stopped', 'It stopped.', ?, ?)`,
      [run, index + 1, 'd'.repeat(64), t(0), t(1)],
    );
    database.run(
      "INSERT INTO procedure_stage (procedure_run, stage, name, state) VALUES (?, 0, 'server', 'stopped')",
      [run],
    );
  }
  const [first, last] = runs;
  // Its Agent restarted while the step ran, so it may have applied.
  database.run("INSERT INTO node (identity, paired_at) VALUES ('node-a', ?)", [t(0)]);
  database.run(
    `INSERT INTO run (identity, node, log, outcome, recorded_at, recorded, procedure_run, procedure_stage)
     VALUES ('run', 'node-a', 'log', 'pending', ?, 1, ?, 0)`,
    [t(0), last!],
  );
  database.run(
    `INSERT INTO run_operation (run, position, operation, formula, formula_version, requires,
       attended, barrier, status, detail, outcome_unknown, status_at)
     VALUES ('run', 0, 'procedures.step:update.server.go', 'procedures.step', 1, '[]', 0, 0,
       'failed', 'stopped', 1, ?)`,
    [t(0)],
  );
  migrate(database, migrations);
  const store = procedureStore(database);
  expect(store.get(first!)).toMatchObject({
    attempt: first,
    inputs: { version: '2.4.0' },
    onFailure: undefined,
    reason: 'It stopped.',
    stages: [{ name: 'server', state: 'stopped' }],
    state: 'stopped',
  });
  expect(store.latest('update')).toMatchObject({ attempt: last, identity: last });
  expect(attemptToContinue(database, 'update')).toBeUndefined();
  expect(stepsInPlace(database, last!)).toEqual([]);
});

test('migration 27 keeps a network hold, and takes one whose run the Hub does not hold', () => {
  migrate(database, migrations.slice(0, 26));
  for (const node of ['node-a', 'node-b']) {
    database.run('INSERT INTO node (identity, paired_at) VALUES (?, ?)', [node, t(0)]);
  }
  database.run(
    `INSERT INTO run (identity, node, log, outcome, recorded_at, recorded)
     VALUES ('run', 'node-a', 'log', 'pending', ?, 1)`,
    [t(0)],
  );
  const insert = `INSERT INTO network_hold (node, run, operation, checks, phase, detail)
    VALUES (?, ?, 'scripts.step:route', 'agent', 'failed', 'It failed.')`;
  database.run(insert, ['node-a', 'run']);
  const before = networkHold(database, nodeIdentitySchema.parse('node-a'));
  migrate(database, migrations);
  expect(networkHold(database, nodeIdentitySchema.parse('node-a'))).toEqual(before);
  database.run(insert, ['node-b', 'unknown']);
});

test('an unknown outcome from before migration 26 still holds, until an operator applies', () => {
  migrate(database, migrations.slice(0, 25));
  const run = newRunIdentity();
  database.run("INSERT INTO node (identity, paired_at) VALUES ('node-a', ?)", [t(0)]);
  database.run(
    `INSERT INTO run (identity, node, log, outcome, recorded_at, recorded, settled_at, ended_at,
       accepted_log, accepted_sequence, accepted_digest)
     VALUES (?1, 'node-a', 'log', 'accepted', ?2, 1, ?2, ?3, 'log', 1, ?4)`,
    [run, t(1), t(2), 'd'.repeat(64)],
  );
  database.run(
    `INSERT INTO run_operation (run, position, operation, formula, formula_version, requires,
       attended, barrier, status, detail, outcome_unknown, status_at)
     VALUES (?, 0, 'scripts.step:setup', 'scripts.step', 2, '[]', 0, 0, 'failed', 'cut off', 1, ?)`,
    [run, t(2)],
  );
  migrate(database, migrations);
  const runs = runStore(database);
  const node = nodeIdentitySchema.parse('node-a');
  expect(runs.unknownOutcome(node)).toMatchObject({ operation: 'scripts.step:setup', run });
  runs.settleUnknown(node, t(3));
  expect(runs.unknownOutcome(node)).toBeUndefined();
});

test('migration 28 marks each run whose pairing ended, by the times the Hub recorded', () => {
  migrate(database, migrations.slice(0, 27));
  const insert = 'INSERT INTO node (identity, paired_at, revoked_at) VALUES (?, ?, ?)';
  database.run(insert, ['node-a', t(5), null]);
  database.run(insert, ['node-b', t(0), t(7)]);
  for (const [index, [node, at]] of [
    ['node-a', t(1)],
    ['node-a', t(6)],
    ['node-b', t(1)],
  ].entries()) {
    database.run(
      `INSERT INTO run (identity, node, log, outcome, recorded_at, recorded)
       VALUES (?, ?, 'log', 'pending', ?, ?)`,
      [`run-${index}`, node!, at!, index + 1],
    );
  }
  migrate(database, migrations);
  expect(
    database.query('SELECT identity, pairing_ended_at FROM run ORDER BY recorded').all(),
  ).toEqual([
    { identity: 'run-0', pairing_ended_at: t(5) },
    { identity: 'run-1', pairing_ended_at: null },
    { identity: 'run-2', pairing_ended_at: t(7) },
  ]);
});
