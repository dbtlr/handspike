import { Database } from 'bun:sqlite';
import { join } from 'node:path';

import type { DriftSnapshot } from '@handspike/api/drift.js';
import { nodeIdentitySchema } from '@handspike/api/identity.js';
import type { NodeIdentity } from '@handspike/api/identity.js';
import { entryDigest, maxEntriesPerReport, reportSchema } from '@handspike/api/report.js';
import type { LogOrigin, Report, ReportEntry } from '@handspike/api/report.js';
import { migrate } from '@handspike/service/migrations.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { afterEach, beforeEach, expect, test } from 'vite-plus/test';

import { migrations } from './migrations.js';
import { openDatabase } from './open.js';
import { reportRecorder } from './reports.js';
import { driftStore, gapLog, lastReports, nodeStateStore, stateShiftLog } from './stores.js';

let directory = '';
let database: Database;

beforeEach(() => {
  directory = makeScratchDirectory('hub-reports');
  database = openDatabase(join(directory, 'hub.db'));
});

afterEach(() => {
  database.close();
});

const nodeA = nodeIdentitySchema.parse('node-a');
const nodeB = nodeIdentitySchema.parse('node-b');
const logOne = '0b3f7c52-6a3e-4c1e-9d55-2f0f6a1b8c4d';
const logTwo = '5e8a1b2c-3d4e-4f5a-8b6c-7d8e9f0a1b2c';
const instance = '1c4e8d63-7b4f-4d2f-8e66-3a1a7b2c9d5e';
const attempt = '2d5f9e74-8c5a-4e3a-9f77-4b2b8c3dae6f';

const t = (offsetMs: number): string =>
  new Date(Date.UTC(2026, 11, 2, 12) + offsetMs).toISOString();
const minutes = (count: number): number => count * 60_000;

// The Hub's clock in these tests, which a test moves.
let hubTime = t(0);
const record = (node: NodeIdentity, sent: Report) =>
  reportRecorder(database, () => hubTime)(node, sent);

// An observed payload for `provider` at `version`.
const observed = (provider: string, version: number) => ({
  data: { version },
  provider,
  status: 'captured',
});

// The Agent's log: entries chained from the first, each observing one provider. The providers
// repeat, so folding them out of order would leave another state.
function agentLog(count: number, { at = t(0), salt = '' } = {}): ReportEntry[] {
  const entries: ReportEntry[] = [];
  let before: string | undefined;
  for (let sequence = 1; sequence <= count; sequence += 1) {
    const body = {
      kind: 'observed' as const,
      occurredAt: at,
      payload: observed(`provider-${sequence % 3}`, sequence * 10 + salt.length),
      sequence,
    };
    const digest = entryDigest(before, body);
    entries.push({ ...body, digest });
    before = digest;
  }
  return entries;
}

type ReportShape = {
  readonly log?: string;
  readonly origin?: LogOrigin;
  readonly after?: ReportEntry | undefined;
  readonly entries?: readonly ReportEntry[];
  readonly node?: { readonly home: string; readonly platform: string };
  readonly drift?: DriftSnapshot;
};

// A report under `log` after the entry `after`, carrying `entries`, parsed as the route parses it.
function report({
  after,
  entries = [],
  log = logOne,
  origin = { kind: 'first-start' },
  node,
  drift,
}: ReportShape = {}): Report {
  return reportSchema.parse({
    after: after === undefined ? undefined : { digest: after.digest, sequence: after.sequence },
    completedAttempts: [attempt],
    drift,
    entries,
    formulas: [{ name: 'brew.formula', version: 1 }],
    instance,
    intervalSeconds: 900,
    log: { createdAt: t(-minutes(60)), identity: log, origin },
    node,
    versions: { agent: '0.1.0', cli: '0.1.0' },
  });
}

const held = (entry: ReportEntry | undefined) =>
  entry === undefined ? undefined : { digest: entry.digest, sequence: entry.sequence };

// What the Hub holds for a Node, apart from when it heard each entry.
const history = (node: NodeIdentity) =>
  stateShiftLog(database)
    .list(node)
    .map(({ digest, kind, log, occurredAt, payload, sequence }) => ({
      digest,
      kind,
      log,
      occurredAt,
      payload,
      sequence,
    }));

test('a first report records its entries at the Hub’s time and answers the last one held', () => {
  const entries = agentLog(2, { at: t(-minutes(1)) });
  hubTime = t(5);
  expect(record(nodeA, report({ entries }))).toEqual({
    last: held(entries[1]),
    log: logOne,
    outcome: 'recorded',
  });
  const recorded = stateShiftLog(database).list(nodeA);
  expect(recorded).toMatchObject(entries);
  expect(recorded.map(({ log, node, recordedAt }) => [log, node, recordedAt])).toEqual([
    [logOne, nodeA, t(5)],
    [logOne, nodeA, t(5)],
  ]);
});

test('a report with no entries answers the last held, or none for a log the Hub holds nothing of', () => {
  expect(record(nodeA, report())).toEqual({ log: logOne, outcome: 'recorded' });
  const entries = agentLog(3);
  record(nodeA, report({ entries }));
  expect(record(nodeA, report())).toEqual({
    last: held(entries[2]),
    log: logOne,
    outcome: 'recorded',
  });
});

test('Node state is the latest result of each provider, folded in sequence order', () => {
  record(nodeA, report({ entries: agentLog(5) }));
  expect(nodeStateStore(database).get(nodeA)).toEqual({
    log: logOne,
    node: nodeA,
    sequence: 5,
    state: {
      'provider-0': observed('provider-0', 30),
      'provider-1': observed('provider-1', 40),
      'provider-2': observed('provider-2', 50),
    },
  });
});

test('an Agent that replays in batches leaves the same state and history as one that never lost the Hub', () => {
  const entries = agentLog(maxEntriesPerReport + 8);

  // node-a reports one entry per check-in.
  let last: ReportEntry | undefined;
  for (const entry of entries) {
    record(nodeA, report({ entries: [entry], ...(last === undefined ? {} : { after: last }) }));
    last = entry;
  }

  // node-b comes back after a lost connection: it learns where the Hub stands, then sends the
  // entries in full reports until the Hub holds them all.
  const first = record(nodeB, report());
  expect(first).toEqual({ log: logOne, outcome: 'recorded' });
  const firstBatch = entries.slice(0, maxEntriesPerReport);
  const answer = record(nodeB, report({ entries: firstBatch }));
  expect(answer).toEqual({ last: held(firstBatch.at(-1)), log: logOne, outcome: 'recorded' });
  record(nodeB, report({ after: firstBatch.at(-1), entries: entries.slice(maxEntriesPerReport) }));

  expect(history(nodeB)).toEqual(history(nodeA));
  expect(history(nodeA)).toHaveLength(entries.length);
  expect(nodeStateStore(database).get(nodeB)?.state).toEqual(
    nodeStateStore(database).get(nodeA)?.state,
  );
  expect(nodeStateStore(database).get(nodeB)?.sequence).toBe(entries.length);
});

test('a resent entry is ignored and keeps the time the Hub first recorded it', () => {
  const entries = agentLog(3);
  hubTime = t(0);
  record(nodeA, report({ entries: entries.slice(0, 2) }));
  hubTime = t(minutes(15));
  expect(record(nodeA, report({ entries }))).toEqual({
    last: held(entries[2]),
    log: logOne,
    outcome: 'recorded',
  });
  expect(
    stateShiftLog(database)
      .list(nodeA)
      .map((entry) => entry.recordedAt),
  ).toEqual([t(0), t(0), t(minutes(15))]);
});

test('a report after a sequence the Hub does not hold records nothing and answers the last held', () => {
  const entries = agentLog(6);
  record(nodeA, report({ entries: entries.slice(0, 2) }));
  expect(record(nodeA, report({ after: entries[3], entries: entries.slice(4) }))).toEqual({
    last: held(entries[1]),
    log: logOne,
    outcome: 'recorded',
  });
  expect(history(nodeA).map((entry) => entry.sequence)).toEqual([1, 2]);
  expect(nodeStateStore(database).get(nodeA)?.sequence).toBe(2);
});

test('an `after` the Hub holds with another digest is a conflict that records nothing', () => {
  const entries = agentLog(3);
  record(nodeA, report({ entries: entries.slice(0, 2) }));
  const restored = agentLog(3, { salt: 'restored' });
  expect(record(nodeA, report({ after: restored[1], entries: restored.slice(2) }))).toEqual({
    code: 'log_conflict',
    last: held(entries[1]),
    log: logOne,
  });
  expect(history(nodeA).map((entry) => entry.digest)).toEqual(
    entries.slice(0, 2).map((entry) => entry.digest),
  );
});

test('an entry the Hub holds with another digest is a conflict, after the entries before it', () => {
  const entries = agentLog(3);
  record(nodeA, report({ entries }));
  // The Agent was restored after entry 1 and logged a different entry 2 and a new entry 3.
  const restored = [...entries.slice(0, 1), ...agentLog(4, { salt: 'restored' }).slice(1)];
  const relinked = relink(restored);
  expect(record(nodeA, report({ entries: relinked }))).toEqual({
    code: 'log_conflict',
    last: held(entries[2]),
    log: logOne,
  });
  expect(history(nodeA).map((entry) => entry.digest)).toEqual(entries.map((entry) => entry.digest));
});

// Chains `entries` again from the first, as an Agent whose log holds them would.
function relink(entries: readonly ReportEntry[]): ReportEntry[] {
  let before: string | undefined;
  return entries.map(({ digest: _digest, ...body }) => {
    const digest = entryDigest(before, body);
    before = digest;
    return { ...body, digest };
  });
}

test('the first log the Hub hears from a Node is no gap', () => {
  record(nodeA, report({ entries: agentLog(2) }));
  expect(gapLog(database).list(nodeA)).toEqual([]);
});

test('a new log records a gap naming the log before it and its last sequence, and restarts Node state', () => {
  record(nodeA, report({ entries: agentLog(4) }));
  hubTime = t(minutes(30));
  const origin = { kind: 'moved-aside-conflict', movedAside: '2026-12-02T12-30-00' } as const;
  const fresh = agentLog(1, { salt: 'fresh' });
  expect(record(nodeA, report({ entries: fresh, log: logTwo, origin }))).toEqual({
    last: held(fresh[0]),
    log: logTwo,
    outcome: 'recorded',
  });
  expect(gapLog(database).list(nodeA)).toEqual([
    {
      createdAt: t(-minutes(60)),
      heardAt: t(minutes(30)),
      log: logTwo,
      node: nodeA,
      origin,
      previous: { log: logOne, sequence: 4 },
    },
  ]);
  expect(nodeStateStore(database).get(nodeA)).toEqual({
    log: logTwo,
    node: nodeA,
    sequence: 1,
    state: { 'provider-1': observed('provider-1', 15) },
  });
  expect(
    history(nodeA).map((entry) => `${entry.log === logOne ? 1 : 2}:${entry.sequence}`),
  ).toEqual(['1:1', '1:2', '1:3', '1:4', '2:1']);
});

test('a new log without entries records its gap and empties Node state', () => {
  record(nodeA, report());
  record(nodeA, report({ log: logTwo }));
  expect(gapLog(database).list(nodeA)).toMatchObject([
    { log: logTwo, previous: { log: logOne, sequence: undefined } },
  ]);
  expect(nodeStateStore(database).get(nodeA)).toEqual({
    log: logTwo,
    node: nodeA,
    sequence: undefined,
    state: {},
  });
});

test('a report under a log the Node used before its current one is a conflict and records nothing', () => {
  const entries = agentLog(4);
  record(nodeA, report({ entries: entries.slice(0, 2) }));
  hubTime = t(minutes(10));
  record(nodeA, report({ log: logTwo }));
  const before = {
    facts: lastReports(database).get(nodeA),
    gaps: gapLog(database).list(nodeA),
    history: history(nodeA),
    state: nodeStateStore(database).get(nodeA),
  };

  hubTime = t(minutes(20));
  expect(record(nodeA, report({ after: entries[1], entries: entries.slice(2) }))).toEqual({
    code: 'log_conflict',
    last: held(entries[1]),
    log: logOne,
  });
  expect({
    facts: lastReports(database).get(nodeA),
    gaps: gapLog(database).list(nodeA),
    history: history(nodeA),
    state: nodeStateStore(database).get(nodeA),
  }).toEqual(before);
});

test('the Hub keeps the facts of the last report under the current log, entries or not', () => {
  hubTime = t(minutes(3));
  record(nodeA, report());
  expect(lastReports(database).get(nodeA)).toEqual({
    completedAttempts: [attempt],
    formulas: [{ name: 'brew.formula', version: 1 }],
    heardAt: t(minutes(3)),
    instance,
    intervalSeconds: 900,
    node: nodeA,
    problem: undefined,
    versions: { agent: '0.1.0', cli: '0.1.0' },
  });
  expect(lastReports(database).get(nodeB)).toBeUndefined();
});

test('the facts of a report that conflicts under the current log are kept', () => {
  const entries = agentLog(2);
  record(nodeA, report({ entries }));
  hubTime = t(minutes(15));
  const restored = agentLog(2, { salt: 'x' });
  expect(record(nodeA, report({ after: restored[1] }))).toMatchObject({ code: 'log_conflict' });
  expect(lastReports(database).get(nodeA)?.heardAt).toBe(t(minutes(15)));
});

test('a report without a CLI version keeps none', () => {
  const withCli = report();
  record(nodeA, { ...withCli, versions: { agent: withCli.versions.agent } });
  expect(lastReports(database).get(nodeA)?.versions).toEqual({ agent: '0.1.0' });
});

test('an entry six minutes ahead is recorded at the Hub’s time and sets the problem; a clean report with entries clears it', () => {
  hubTime = t(0);
  const entries = agentLog(2, { at: t(minutes(6)) });
  const ahead = entries.slice(0, 1);
  expect(record(nodeA, report({ entries: ahead }))).toMatchObject({ outcome: 'recorded' });
  expect(stateShiftLog(database).list(nodeA)).toMatchObject([
    { occurredAt: t(minutes(6)), recordedAt: t(0) },
  ]);
  const problem = lastReports(database).get(nodeA)?.problem;
  expect(problem).toContain('6 minutes ahead');

  hubTime = t(minutes(15));
  record(nodeA, report({ after: ahead[0], entries: entries.slice(1) }));
  expect(lastReports(database).get(nodeA)?.problem).toBeUndefined();
});

test('a report with no entries leaves the last report problem as it was', () => {
  hubTime = t(0);
  const ahead = agentLog(1, { at: t(minutes(6)) });
  record(nodeA, report({ entries: ahead }));
  const problem = lastReports(database).get(nodeA)?.problem;
  expect(problem).toContain('6 minutes ahead');

  hubTime = t(minutes(15));
  record(nodeA, report({ after: ahead[0] }));
  record(nodeA, report());
  expect(lastReports(database).get(nodeA)).toMatchObject({ heardAt: t(minutes(15)), problem });
});

test('an entry exactly five minutes ahead is no problem', () => {
  hubTime = t(0);
  record(nodeA, report({ entries: agentLog(1, { at: t(minutes(5)) }) }));
  expect(lastReports(database).get(nodeA)?.problem).toBeUndefined();
});

test('a time from the Hub’s clock that is not an instant is refused and records nothing', () => {
  expect(() =>
    reportRecorder(database, () => 'now')(nodeA, report({ entries: agentLog(1) })),
  ).toThrow(RangeError);
  expect(stateShiftLog(database).list(nodeA)).toEqual([]);
});

// Opens, as the test's database, one that was at migration 2 holding two entries of logOne from
// node-a, as that schema allowed: entries without digests.
function openDatabaseBeforeDigests(): void {
  const path = join(directory, 'old.db');
  const old = new Database(path, { create: true, strict: true });
  migrate(old, migrations.slice(0, 2));
  for (const sequence of [1, 2]) {
    old.run(
      `INSERT INTO state_shift (node, log, sequence, occurred_at, recorded_at, kind, payload, arrival)
       VALUES ('node-a', ?, ?, ?, ?, 'changed', '{}', ?)`,
      [logOne, sequence, t(0), t(0), sequence],
    );
  }
  old.close();
  database.close();
  database = openDatabase(path);
}

test('a log recorded before digests existed conflicts, and the Agent’s next log is a gap after it', () => {
  openDatabaseBeforeDigests();

  expect(record(nodeA, report({ entries: agentLog(3) }))).toEqual({
    code: 'log_conflict',
    log: logOne,
  });
  expect(history(nodeA).map((entry) => entry.digest)).toEqual([undefined, undefined]);

  const origin = { kind: 'moved-aside-conflict', movedAside: 'log-1' } as const;
  expect(record(nodeA, report({ log: logTwo, origin }))).toEqual({
    log: logTwo,
    outcome: 'recorded',
  });
  expect(gapLog(database).list(nodeA)).toMatchObject([
    { log: logTwo, origin, previous: { log: logOne, sequence: 2 } },
  ]);
});

test('every report under a log whose last held entry has no digest, the empty probe included, conflicts and records no entry, keeping its facts', () => {
  openDatabaseBeforeDigests();
  const before = { history: history(nodeA), state: nodeStateStore(database).get(nodeA) };
  hubTime = t(minutes(10));
  expect(record(nodeA, report())).toEqual({ code: 'log_conflict', log: logOne });
  expect(record(nodeA, report({ entries: agentLog(1) }))).toEqual({
    code: 'log_conflict',
    log: logOne,
  });
  expect({ history: history(nodeA), state: nodeStateStore(database).get(nodeA) }).toEqual(before);
  // The report is under the Node's current log, so its facts are kept (ADR-0043).
  expect(lastReports(database).get(nodeA)?.heardAt).toBe(t(minutes(10)));
});

test('the Hub keeps the Node facts of the last report, replaces them, and clears them for a report without', () => {
  record(nodeA, report());
  expect(lastReports(database).get(nodeA)).toMatchObject({ home: undefined, platform: undefined });
  record(nodeA, report({ node: { home: '/home/user', platform: 'linux' } }));
  expect(lastReports(database).get(nodeA)).toMatchObject({
    home: '/home/user',
    platform: 'linux',
  });
  record(nodeA, report({ node: { home: '/Users/user', platform: 'darwin' } }));
  expect(lastReports(database).get(nodeA)).toMatchObject({
    home: '/Users/user',
    platform: 'darwin',
  });
  record(nodeA, report());
  expect(lastReports(database).get(nodeA)).toMatchObject({ home: undefined, platform: undefined });
});

// A drifted thing as an Agent reports it, `since` by the Agent's clock.
const drifted = (
  thing: string,
  outcome: 'drifted' | 'unrecognized' | 'unchecked' = 'drifted',
  since = t(-minutes(30)),
) => ({
  detail: `${thing} differs`,
  formula: 'files.file',
  formulaVersion: 2,
  outcome,
  since,
  thing,
});

const snapshot = (
  things: ReturnType<typeof drifted>[],
  { checkedAt = t(-minutes(1)), omitted = 0 } = {},
): DriftSnapshot => ({ checkedAt, omitted, things });

test('a report with drift keeps it, stamped with the Hub’s time beside the Agent’s', () => {
  hubTime = t(5);
  const sent = snapshot([drifted('files.file:a'), drifted('files.file:b', 'unchecked')], {
    omitted: 3,
  });
  record(nodeA, report({ drift: sent }));
  expect(driftStore(database).get(nodeA)).toEqual({
    checkedAt: sent.checkedAt,
    heardAt: t(5),
    omitted: 3,
    things: sent.things.map((thing) => ({
      detail: thing.detail,
      formula: thing.formula,
      formulaVersion: thing.formulaVersion,
      heardAt: t(5),
      outcome: thing.outcome,
      since: thing.since,
      thing: thing.thing,
    })),
  });
});

test('a drifted thing keeps the reason the Agent gave, and one without has none', () => {
  const lost = { ...drifted('files.file:a', 'unchecked'), reason: 'formula-version-lost' as const };
  record(nodeA, report({ drift: snapshot([lost, drifted('files.file:b')]) }));
  const things = driftStore(database).get(nodeA)?.things;
  expect(things?.map(({ reason }) => reason)).toEqual(['formula-version-lost', undefined]);
});

// A thing whose formula was retired, as an Agent reports it.
const retiredThing = (thing: string, since = t(-minutes(30))) => ({
  formula: 'brew.formula',
  formulaVersion: 3,
  since,
  thing,
});

test('the things whose formula was retired are kept apart from drift, each heard once', () => {
  hubTime = t(5);
  const sent: DriftSnapshot = {
    ...snapshot([drifted('files.file:a')]),
    retired: { omitted: 4, things: [retiredThing('brew.formula:jq')] },
  };
  record(nodeA, report({ drift: sent }));
  hubTime = t(10);
  record(nodeA, report({ drift: { ...sent, checkedAt: t(9) } }));
  const kept = driftStore(database).get(nodeA);
  expect(kept?.things.map(({ thing }) => thing)).toEqual(['files.file:a']);
  expect(kept?.retired).toEqual({
    omitted: 4,
    things: [{ ...retiredThing('brew.formula:jq'), heardAt: t(5) }],
  });
});

test('a snapshot from an Agent that sends no retired things names none, and replaces the ones held', () => {
  record(
    nodeA,
    report({
      drift: {
        ...snapshot([]),
        retired: { omitted: 0, things: [retiredThing('brew.formula:jq')] },
      },
    }),
  );
  record(nodeA, report({ drift: snapshot([]) }));
  expect(driftStore(database).get(nodeA)).not.toHaveProperty('retired');
});

test('a Node that never reported drift has none, and so has another Node', () => {
  record(nodeA, report({ drift: snapshot([]) }));
  expect(driftStore(database).get(nodeB)).toBeUndefined();
});

test('an empty snapshot is kept as everything holding', () => {
  record(nodeA, report({ drift: snapshot([]) }));
  expect(driftStore(database).get(nodeA)).toMatchObject({ omitted: 0, things: [] });
});

test('a report without drift leaves the Node’s drift as it was', () => {
  hubTime = t(5);
  record(nodeA, report({ drift: snapshot([drifted('files.file:a')]) }));
  hubTime = t(10);
  record(nodeA, report());
  expect(driftStore(database).get(nodeA)).toMatchObject({
    heardAt: t(5),
    things: [{ thing: 'files.file:a' }],
  });
});

test('a new snapshot replaces the one before it, dropping a thing that holds again', () => {
  record(nodeA, report({ drift: snapshot([drifted('files.file:a'), drifted('files.file:b')]) }));
  hubTime = t(10);
  record(nodeA, report({ drift: snapshot([drifted('files.file:b')], { omitted: 1 }) }));
  const kept = driftStore(database).get(nodeA);
  expect(kept?.things.map(({ thing }) => thing)).toEqual(['files.file:b']);
  expect(kept).toMatchObject({ heardAt: t(10), omitted: 1 });
});

test('a thing keeps the time the Hub first heard it while its outcome stays the same', () => {
  hubTime = t(5);
  record(nodeA, report({ drift: snapshot([drifted('files.file:a')]) }));
  hubTime = t(10);
  record(nodeA, report({ drift: snapshot([drifted('files.file:a', 'drifted', t(-minutes(5)))]) }));
  expect(driftStore(database).get(nodeA)?.things).toMatchObject([
    { heardAt: t(5), since: t(-minutes(5)) },
  ]);
});

test('a thing that changes outcome starts a new heard time', () => {
  hubTime = t(5);
  record(nodeA, report({ drift: snapshot([drifted('files.file:a')]) }));
  hubTime = t(10);
  record(nodeA, report({ drift: snapshot([drifted('files.file:a', 'unchecked')]) }));
  expect(driftStore(database).get(nodeA)?.things).toMatchObject([
    { heardAt: t(10), outcome: 'unchecked' },
  ]);
});

test('a thing that reappears after it held or was omitted starts a new heard time', () => {
  hubTime = t(5);
  record(nodeA, report({ drift: snapshot([drifted('files.file:a')]) }));
  hubTime = t(10);
  record(nodeA, report({ drift: snapshot([], { omitted: 1 }) }));
  hubTime = t(15);
  record(nodeA, report({ drift: snapshot([drifted('files.file:a')]) }));
  expect(driftStore(database).get(nodeA)?.things).toMatchObject([{ heardAt: t(15) }]);
});

test('a report answered as a conflict records no drift', () => {
  const entries = agentLog(2);
  record(nodeA, report({ entries }));
  const restored = agentLog(3, { salt: 'restored' });
  const answer = record(
    nodeA,
    report({
      after: restored[1],
      drift: snapshot([drifted('files.file:a')]),
      entries: restored.slice(2),
    }),
  );
  expect(answer).toMatchObject({ code: 'log_conflict' });
  expect(driftStore(database).get(nodeA)).toBeUndefined();
});

test('drift of one Node does not touch another’s', () => {
  record(nodeA, report({ drift: snapshot([drifted('files.file:a')]) }));
  record(nodeB, report({ drift: snapshot([]) }));
  expect(driftStore(database).get(nodeA)?.things).toHaveLength(1);
});
