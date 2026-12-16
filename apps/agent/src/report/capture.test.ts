import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { canonicalJson } from '@handspike/api/json.js';
import { maxEntryBytes, captureSourceIdPattern } from '@handspike/api/report.js';
import type { CaptureScope } from '@handspike/api/report.js';
import { sha256 } from '@handspike/engine/capture/files.js';
import { capture, captureContext } from '@handspike/engine/capture/run.js';
import { files, maxFileBytes, maxTotalBytes } from '@handspike/engine/capture/sources/files.js';
import { captureSourceIds } from '@handspike/engine/capture/sources/index.js';
import type { CaptureOutcome } from '@handspike/engine/capture/types.js';
import { scriptedExecutor } from '@handspike/engine/executor/scripted.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import type { Host } from '@loomcli/core';
import { afterEach, beforeEach, expect, test } from 'vite-plus/test';

import { importJournal } from '../state/job-journal.js';
import { openLocalLog } from '../state/log.js';
import type { LocalLog } from '../state/log.js';
import { makeScratchState } from '../state/scratch-state.js';
import { captureNode, logChanges, nodeHost } from './capture.js';

const at = '2026-12-01T00:00:00.000Z';
const later = '2026-12-01T00:15:00.000Z';
let log: LocalLog;

beforeEach(() => {
  const paths = makeScratchState(process.getuid?.() ?? 0, process.platform);
  log = openLocalLog({ now: at, paths, platform: process.platform });
});

afterEach(() => {
  log.close();
});

// One outcome of each status, from capture sources a primitive or a lane could supply.
const outcomes: CaptureOutcome[] = [
  {
    data: { files: [{ exists: true, path: '~/.zshrc', sha256: 'a'.repeat(64) }] },
    provider: 'files',
    status: 'captured',
    summary: '1 of 1 owned files present',
  },
  { provider: 'packages', status: 'absent', summary: 'no package manager' },
  { provider: 'services', status: 'skipped', summary: 'does not apply to debian' },
  { provider: 'jobs', status: 'failed', summary: 'the job results could not be read' },
];

test('every capture source the engine has has an id a report may name', () => {
  expect(captureSourceIds.length).toBeGreaterThan(0);
  expect(captureSourceIds.filter((id) => !captureSourceIdPattern.test(id))).toEqual([]);
});

test('a new log records every capture source, each as one observed entry holding its whole outcome', () => {
  const appended = logChanges({ log, occurredAt: at, outcomes });
  expect(appended.map((entry) => entry.sequence)).toEqual([1, 2, 3, 4]);
  expect(
    log.readSince(0, 10).map(({ kind, occurredAt, payload }) => ({ kind, occurredAt, payload })),
  ).toEqual(outcomes.map((payload) => ({ kind: 'observed', occurredAt: at, payload })));
});

test('an unchanged capture appends nothing, whatever order its keys come in', () => {
  logChanges({ log, occurredAt: at, outcomes });
  const reordered: CaptureOutcome[] = outcomes.map((outcome) =>
    outcome.status === 'captured'
      ? {
          data: { files: [{ exists: true, path: '~/.zshrc', sha256: 'a'.repeat(64) }] },
          provider: outcome.provider,
          status: outcome.status,
          summary: outcome.summary,
        }
      : outcome,
  );
  expect(logChanges({ log, occurredAt: later, outcomes: reordered })).toEqual([]);
  expect(log.lastSequence()).toBe(4);
});

test('a changed capture source appends exactly one entry, with its own new outcome', () => {
  logChanges({ log, occurredAt: at, outcomes });
  const changed: CaptureOutcome = {
    data: { installed: ['tool'] },
    provider: 'packages',
    status: 'captured',
    summary: '1 package',
  };
  const appended = logChanges({
    log,
    occurredAt: later,
    outcomes: outcomes.map((outcome) => (outcome.provider === 'packages' ? changed : outcome)),
  });
  expect(appended).toEqual([
    expect.objectContaining({ kind: 'observed', occurredAt: later, payload: changed, sequence: 5 }),
  ]);
  expect(log.lastSequence()).toBe(5);
});

test('a source that fails logs its failure once, and its recovery logs its whole result again', () => {
  const captured = outcomes[0]!;
  const failed: CaptureOutcome = { provider: 'files', status: 'failed', summary: 'EACCES' };
  const third = '2026-12-01T00:30:00.000Z';
  logChanges({ log, occurredAt: at, outcomes: [captured] });
  expect(logChanges({ log, occurredAt: later, outcomes: [failed] })).toHaveLength(1);
  expect(logChanges({ log, occurredAt: later, outcomes: [failed] })).toEqual([]);
  expect(logChanges({ log, occurredAt: third, outcomes: [captured] })).toHaveLength(1);
  expect(logChanges({ log, occurredAt: third, outcomes: [captured] })).toEqual([]);
  expect(log.readSince(0, 10).map(({ payload }) => payload)).toEqual([captured, failed, captured]);
});

test('a value JSON drops, such as an undefined field, is dropped as JSON drops it', () => {
  const outcome: CaptureOutcome = {
    data: { kept: 1, missing: undefined },
    provider: 'packages',
    status: 'captured',
    summary: 'packages',
  };
  logChanges({ log, occurredAt: at, outcomes: [outcome] });
  expect(log.entryAt(1)?.payload).toEqual({
    data: { kept: 1 },
    provider: 'packages',
    status: 'captured',
    summary: 'packages',
  });
  expect(logChanges({ log, occurredAt: later, outcomes: [outcome] })).toEqual([]);
});

test('a result too large for one entry is logged once as failed, naming its size and the limit', () => {
  // The result's canonical JSON is 1,100,075 bytes: the blob and 75 bytes around it.
  const big: CaptureOutcome = {
    data: { blob: 'x'.repeat(1_100_000) },
    provider: 'files',
    status: 'captured',
    summary: 'big',
  };
  const failed = {
    provider: 'files',
    status: 'failed',
    summary:
      'The result is 1100075 bytes, over the 1048576 bytes one log entry carries, so it is not logged.',
  };
  expect(logChanges({ log, occurredAt: at, outcomes: [big] })).toEqual([
    expect.objectContaining({ payload: failed, sequence: 1 }),
  ]);
  expect(logChanges({ log, occurredAt: later, outcomes: [big] })).toEqual([]);
  expect(log.lastSequence()).toBe(1);
});

// An outcome whose canonical JSON is `bytes` long: 75 bytes around its blob, as in the test above.
const sized = (bytes: number): CaptureOutcome => ({
  data: { blob: 'x'.repeat(bytes - 75) },
  provider: 'files',
  status: 'captured',
  summary: 'big',
});

test('a result of exactly maxEntryBytes is logged as itself, and one byte more as failed', () => {
  expect(Buffer.byteLength(canonicalJson(sized(maxEntryBytes)))).toBe(maxEntryBytes);
  const [exact] = logChanges({ log, occurredAt: at, outcomes: [sized(maxEntryBytes)] });
  expect(exact?.payload).toEqual(sized(maxEntryBytes));
  const [over] = logChanges({ log, occurredAt: later, outcomes: [sized(maxEntryBytes + 1)] });
  expect(over?.payload).toMatchObject({ provider: 'files', status: 'failed' });
});

test('the entry bound counts bytes, not characters', () => {
  // 600,000 é are 1.2 MB of UTF-8, over the bound, though fewer characters than it.
  const [entry] = logChanges({
    log,
    occurredAt: at,
    outcomes: [
      { data: { s: 'é'.repeat(600_000) }, provider: 'files', status: 'captured', summary: 's' },
    ],
  });
  expect(entry?.payload).toMatchObject({ provider: 'files', status: 'failed' });
});

test('the Node is described by its name and its platform, with nothing the layers would add', () => {
  expect(nodeHost('node-a', 'darwin')).toEqual({
    access: 'admin',
    grants: [],
    lifecycle: 'long-lived',
    name: 'node-a',
    os: 'darwin',
    tags: [],
  });
  expect(nodeHost('node-b', 'linux').os).toBe('debian');
});

test('a capture whose signal has stopped logs every capture source that applies as failed, naming why', async () => {
  const home = makeScratchDirectory('agent-capture');
  const host = { env: { HOME: home }, home, platform: 'linux' } as Partial<Host> as Host;
  const stop = new AbortController();
  stop.abort(new Error('The capture passed its bound of 0.5 s.'));
  const stopped = await captureNode({ host, name: 'node-a', signal: stop.signal });
  expect(stopped.length).toBeGreaterThan(0);
  for (const outcome of stopped) {
    expect(outcome).toEqual({
      provider: outcome.provider,
      status: 'failed',
      summary: `The capture was stopped before it reached ${outcome.provider}: The capture passed its bound of 0.5 s.`,
    });
  }
});

test('capture within a scope reads the files it names, and without one reads none', async () => {
  const home = makeScratchDirectory('agent-capture-home');
  writeFileSync(join(home, '.zshrc'), 'export A=1\n');
  const host = { cwd: home, env: {}, home, platform: 'linux' } as Partial<Host> as Host;
  const filesOf = async (scope?: CaptureScope) => {
    const captured = await captureNode({
      host,
      name: 'node-a',
      scope,
      signal: new AbortController().signal,
    });
    return captured.find(({ provider }) => provider === 'files');
  };
  expect(JSON.stringify(await filesOf({ files: ['~/.zshrc'] }))).toContain('.zshrc');
  expect(JSON.stringify(await filesOf())).not.toContain('.zshrc');
}, 30_000);

// The files source's outcome over `sizes`, one file of that many bytes each, read through a
// scripted executor under a scratch home, as one log entry records it.
async function filesEntry(sizes: readonly number[]) {
  const home = makeScratchDirectory('agent-capture-files');
  const paths = sizes.map((size, i) => {
    writeFileSync(join(home, `f${i}.conf`), 'a'.repeat(size));
    return `~/f${i}.conf`;
  });
  const host = { cwd: home, env: {}, home, platform: 'linux' } as Partial<Host> as Host;
  const ctx = captureContext(host, nodeHost('node-a', 'linux'), new AbortController().signal, {
    files: paths,
  });
  logChanges({
    log,
    occurredAt: at,
    outcomes: await capture([files], { ...ctx, executor: scriptedExecutor(home) }),
  });
  return log.entryAt(1)?.payload;
}

test('the Agent logs the hash and metadata of a file at the size limit without its text', async () => {
  const payload = await filesEntry([maxFileBytes]);
  expect(payload).toMatchObject({
    data: { files: [{ sha256: sha256('a'.repeat(maxFileBytes)), size: maxFileBytes }] },
    provider: 'files',
    status: 'captured',
  });
  expect(payload).not.toHaveProperty('data.files.0.content');
});

test('the files source with files past its total budget is logged as captured, within one entry', async () => {
  const count = Math.ceil(maxTotalBytes / maxFileBytes) + 2;
  const payload = await filesEntry(Array.from({ length: count }, () => maxFileBytes));
  expect(payload).toMatchObject({ provider: 'files', status: 'captured' });
  expect(Buffer.byteLength(canonicalJson(payload))).toBeLessThanOrEqual(maxEntryBytes);
});

test('an opted-out Mac without declarations does not run Homebrew or report an empty installation', async () => {
  const home = makeScratchDirectory('no-brew');
  const host = { cwd: home, env: {}, home, platform: 'darwin' } as Partial<Host> as Host;
  const captured = await captureNode({
    host,
    name: 'node-a',
    scope: { files: [], packages: { inventory: false, items: [] } },
    signal: new AbortController().signal,
  });
  expect(captured.find((outcome) => outcome.provider === 'packages')).toEqual({
    provider: 'packages',
    status: 'absent',
    summary: 'Package reporting disabled',
  });
});

test('job capture distinguishes login availability from a verified unattended account', async () => {
  const home = makeScratchDirectory('job-capture');
  const host = { cwd: home, env: {}, home, platform: 'darwin' } as Partial<Host> as Host;
  const executor = scriptedExecutor(home, {
    '/bin/launchctl': () => ({ code: 125, stderr: '', stdout: '' }),
    '/usr/bin/id': (args) => ({
      code: args.includes('missing') ? 1 : 0,
      stderr: '',
      stdout: args.includes('root') ? '0\n' : '501\n',
    }),
  });
  const captures = await captureNode({
    executor,
    host,
    name: 'node-a',
    scope: { files: [], jobs: ['missing', 'root'] },
    signal: new AbortController().signal,
  });
  expect(captures.find((o) => o.provider === 'jobs')).toMatchObject({
    data: { accounts: ['root'], rows: [], session: false },
    status: 'captured',
  });
});

test('import only complete occurrence evidence, exactly once even across repeated captures', async () => {
  const home = makeScratchDirectory('job-events');
  const path = join(home, 'events.jsonl');

  const entry = { event: 'missed', installation: 'abc', name: 'sync', scheduledAt: at };
  const second = { ...entry, event: 'overlap', scheduledAt: later };
  const collect = () => importJournal(log, path, 'abc', later, new AbortController().signal);
  writeFileSync(path, `${JSON.stringify(entry)}\n{`);
  await collect();
  expect(log.occurrenceCount('abc')).toBe(1);
  writeFileSync(path, [entry, second].map((e) => `${JSON.stringify(e)}\n`).join(''));
  await collect();
  await collect();
  expect(log.readSince(0, 10).map((e) => e.payload)).toEqual([entry, second]);
  writeFileSync(path, '');
  await expect(collect()).rejects.toThrow(/lost/u);
});

test('a backlog of scheduled evidence drains in bounded batches without skipping the boundary', async () => {
  const home = makeScratchDirectory('job-backlog');
  const path = join(home, 'events.jsonl');

  const lines = Array.from({ length: 600 }, (_, i) =>
    JSON.stringify({
      event: 'missed',
      installation: 'long',
      name: 'sync',
      scheduledAt: new Date(Date.parse(at) + i * 60000).toISOString(),
    }),
  );
  writeFileSync(path, `${lines.join('\n')}\n`);
  const collect = () => importJournal(log, path, 'long', later, new AbortController().signal);
  await collect();
  expect(log.occurrenceCount('long')).toBe(512);
  await collect();
  expect(log.occurrenceCount('long')).toBe(600);
  expect(log.readSince(511, 1)[0]?.payload).toEqual(JSON.parse(lines[511]!));
});

test('a logged-out user manager keeps session installations visible without claiming registration', async () => {
  const home = makeScratchDirectory('job-logout');
  const host = { cwd: home, env: {}, home, platform: 'linux' } as Partial<Host> as Host;
  const installation = crypto.randomUUID();
  const dir = join(home, '.local/state/handspike/jobs', installation);
  const row = {
    digest: 'a'.repeat(64),
    installation,
    installedAt: at,
    name: 'sync',
    registered: false,
    schedule: { everyMinutes: 15 },
    system: false,
  };
  let available = false;
  let manager: string | undefined = 'inactive';
  const executor = scriptedExecutor(home, {
    '/usr/bin/id': () => ({ code: 0, stderr: '', stdout: '501\n' }),
    '/usr/bin/systemctl': (args) => {
      if (args[0] === '--system') {
        expect(args).toEqual([
          '--system',
          'show',
          '--property=ActiveState',
          '--value',
          'user@501.service',
        ]);
        return manager === undefined ? undefined : { code: 0, stderr: '', stdout: `${manager}\n` };
      }
      return available && args.includes('--property=Version')
        ? { code: 0, stderr: '', stdout: 'Version=257\n' }
        : {
            code: 1,
            stderr: available
              ? 'inspection failed'
              : 'Failed to connect to user scope bus via local transport: No medium found',
            stdout: '',
          };
    },
  });
  await executor.writeFile(
    join(dir, 'installation.json'),
    JSON.stringify({ account: 'user', os: 'linux', row, runnerHash: 'a'.repeat(64), uid: '501' }),
    0o600,
  );
  await executor.writeFile(join(dir, 'enabled'), at, 0o600);
  const inspect = async () =>
    (
      await captureNode({
        executor,
        host,
        name: 'node-a',
        scope: { files: [], jobs: [] },
        signal: new AbortController().signal,
      })
    ).find((o) => o.provider === 'jobs');
  expect(await inspect()).toMatchObject({
    data: {
      rows: [{ enabled: true, installation, name: 'sync', registered: false }],
      session: false,
    },
    status: 'captured',
  });
  manager = 'active';
  expect(await inspect()).toMatchObject({
    status: 'failed',
    summary: expect.stringContaining('user manager'),
  });
  manager = undefined;
  expect(await inspect()).toMatchObject({
    status: 'failed',
    summary: expect.stringContaining('user manager'),
  });
  available = true;
  expect(await inspect()).toMatchObject({
    status: 'failed',
    summary: expect.stringContaining('could not inspect'),
  });
});
