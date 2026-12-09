import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { canonicalJson } from '@handspike/api/json.js';
import { maxEntryBytes, providerIdPattern } from '@handspike/api/report.js';
import type { CaptureScope } from '@handspike/api/report.js';
import { capture, captureContext } from '@handspike/engine/capture/run.js';
import type { CaptureOutcome } from '@handspike/engine/capture/types.js';
import { scriptedExecutor } from '@handspike/engine/executor/scripted.js';
import { files, maxFileBytes, maxTotalBytes } from '@handspike/engine/providers/files.js';
import { providerIds } from '@handspike/engine/providers/index.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { processHandle } from '@loomcli/core';
import type { Host } from '@loomcli/core';
import { afterEach, beforeEach, expect, test } from 'vite-plus/test';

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

const outcomes: CaptureOutcome[] = [
  {
    data: { name: 'node-a', tools: ['git', 'mise'] },
    provider: 'shell',
    status: 'captured',
    summary: 'zsh',
  },
  { provider: 'brew', status: 'absent', summary: 'brew is not installed' },
  { provider: 'apps', status: 'skipped', summary: 'does not apply to debian' },
  { provider: 'git', status: 'failed', summary: 'git config failed' },
];

test('every provider the engine captures has an id a report may name', () => {
  expect(providerIds.length).toBeGreaterThan(0);
  expect(providerIds.filter((id) => !providerIdPattern.test(id))).toEqual([]);
});

test('a new log records every provider, each as one observed entry holding its whole outcome', () => {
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
          data: { name: 'node-a', tools: ['git', 'mise'] },
          provider: outcome.provider,
          status: outcome.status,
          summary: outcome.summary,
        }
      : outcome,
  );
  expect(logChanges({ log, occurredAt: later, outcomes: reordered })).toEqual([]);
  expect(log.lastSequence()).toBe(4);
});

test('a changed provider appends exactly one entry, with its new outcome', () => {
  logChanges({ log, occurredAt: at, outcomes });
  const changed: CaptureOutcome = {
    data: { version: '4.4' },
    provider: 'brew',
    status: 'captured',
    summary: 'brew 4.4',
  };
  const appended = logChanges({
    log,
    occurredAt: later,
    outcomes: outcomes.map((outcome) => (outcome.provider === 'brew' ? changed : outcome)),
  });
  expect(appended).toEqual([
    expect.objectContaining({ kind: 'observed', occurredAt: later, payload: changed, sequence: 5 }),
  ]);
  expect(log.lastSequence()).toBe(5);
});

test('a value JSON drops, such as an undefined field, is dropped as JSON drops it', () => {
  const outcome: CaptureOutcome = {
    data: { kept: 1, missing: undefined },
    provider: 'mise',
    status: 'captured',
    summary: 'mise',
  };
  logChanges({ log, occurredAt: at, outcomes: [outcome] });
  expect(log.entryAt(1)?.payload).toEqual({
    data: { kept: 1 },
    provider: 'mise',
    status: 'captured',
    summary: 'mise',
  });
  expect(logChanges({ log, occurredAt: later, outcomes: [outcome] })).toEqual([]);
});

test('a result too large for one entry is logged once as failed, naming its size and the limit', () => {
  // The result's canonical JSON is 1,100,080 bytes: the blob and 80 bytes around it.
  const big: CaptureOutcome = {
    data: { blob: 'x'.repeat(1_100_000) },
    provider: 'workspaces',
    status: 'captured',
    summary: 'big',
  };
  const failed = {
    provider: 'workspaces',
    status: 'failed',
    summary:
      'The result is 1100080 bytes, over the 1048576 bytes one log entry carries, so it is not logged.',
  };
  expect(logChanges({ log, occurredAt: at, outcomes: [big] })).toEqual([
    expect.objectContaining({ payload: failed, sequence: 1 }),
  ]);
  expect(logChanges({ log, occurredAt: later, outcomes: [big] })).toEqual([]);
  expect(log.lastSequence()).toBe(1);
});

// An outcome whose canonical JSON is `bytes` long: 80 bytes around its blob, as in the test above.
const sized = (bytes: number): CaptureOutcome => ({
  data: { blob: 'x'.repeat(bytes - 80) },
  provider: 'workspaces',
  status: 'captured',
  summary: 'big',
});

test('a result of exactly maxEntryBytes is logged as itself, and one byte more as failed', () => {
  expect(Buffer.byteLength(canonicalJson(sized(maxEntryBytes)))).toBe(maxEntryBytes);
  const [exact] = logChanges({ log, occurredAt: at, outcomes: [sized(maxEntryBytes)] });
  expect(exact?.payload).toEqual(sized(maxEntryBytes));
  const [over] = logChanges({ log, occurredAt: later, outcomes: [sized(maxEntryBytes + 1)] });
  expect(over?.payload).toMatchObject({ provider: 'workspaces', status: 'failed' });
});

test('the entry bound counts bytes, not characters', () => {
  // 600,000 é are 1.2 MB of UTF-8, over the bound, though fewer characters than it.
  const [entry] = logChanges({
    log,
    occurredAt: at,
    outcomes: [
      { data: { s: 'é'.repeat(600_000) }, provider: 'git', status: 'captured', summary: 's' },
    ],
  });
  expect(entry?.payload).toMatchObject({ provider: 'git', status: 'failed' });
});

test('the Node is described by its name and its platform, with nothing the layers would add', () => {
  expect(nodeHost('node-a', 'darwin')).toEqual({
    access: 'admin',
    grants: [],
    harnesses: [],
    lifecycle: 'long-lived',
    name: 'node-a',
    os: 'darwin',
    roles: [],
    tags: [],
  });
  expect(nodeHost('node-b', 'linux').os).toBe('debian');
});

test('a capture its signal stops logs the provider it cut off, and every one after it that applies, as failed', async () => {
  const home = makeScratchDirectory('agent-capture');
  // A git that answers its version and then hangs reading the config.
  const bin = join(home, 'bin');
  mkdirSync(bin);
  writeFileSync(
    join(bin, 'git'),
    '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "git version 2.47.0"; exit 0; fi\nexec /bin/sleep 30\n',
  );
  chmodSync(join(bin, 'git'), 0o755);
  const handle = processHandle();
  const host = {
    env: { HOME: home, PATH: bin },
    home,
    platform: 'linux',
    spawn: (command, args, options) =>
      handle.spawn(command, args, {
        ...options,
        cwd: options?.cwd ?? '/',
        env: options?.env ?? {},
      }),
  } as Partial<Host> as Host;
  const stop = new AbortController();
  setTimeout(() => stop.abort(new Error('The capture passed its bound of 0.5 s.')), 500);
  const stopped = await captureNode({ host, name: 'node-a', signal: stop.signal });
  const cut = stopped.findIndex((outcome) => outcome.provider === 'git');
  expect(stopped[cut]).toEqual({
    provider: 'git',
    status: 'failed',
    summary: 'The capture was stopped before git finished: The capture passed its bound of 0.5 s.',
  });
  expect(stopped.slice(cut + 1).length).toBeGreaterThan(0);
  expect(stopped.find(({ provider }) => provider === 'apps')).toMatchObject({
    status: 'skipped',
  });
  // A provider that does not apply to the Node, such as apps on Linux, is skipped as ever.
  for (const outcome of stopped.slice(cut + 1).filter(({ status }) => status !== 'skipped')) {
    expect(outcome).toEqual({
      provider: outcome.provider,
      status: 'failed',
      summary: `The capture was stopped before it reached ${outcome.provider}: The capture passed its bound of 0.5 s.`,
    });
  }
  // The providers before git finished before the bound, and keep what they read.
  for (const outcome of stopped.slice(0, cut)) {
    expect(outcome.summary).not.toContain('stopped');
  }
}, 10_000);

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
  expect(JSON.stringify(await filesOf({ files: ['~/.zshrc'], workspaceRoot: '~/work' }))).toContain(
    '.zshrc',
  );
  expect(JSON.stringify(await filesOf())).not.toContain('.zshrc');
}, 30_000);

// The files provider's outcome over `sizes`, one file of that many bytes each, read through a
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
  const [entry] = logChanges({
    log,
    occurredAt: at,
    outcomes: await capture([files], { ...ctx, executor: scriptedExecutor(home) }),
  });
  return entry?.payload;
}

test('the files provider with its largest file under the bound is logged as captured, not failed', async () => {
  const payload = await filesEntry([maxFileBytes]);
  expect(payload).toMatchObject({ provider: 'files', status: 'captured' });
  expect(payload).toMatchObject({ data: { files: [{ size: maxFileBytes }] } });
  expect(JSON.stringify(payload)).toContain('a'.repeat(maxFileBytes));
});

test('the files provider with files past its total budget is logged as captured, within one entry', async () => {
  const count = Math.ceil(maxTotalBytes / maxFileBytes) + 2;
  const payload = await filesEntry(Array.from({ length: count }, () => maxFileBytes));
  expect(payload).toMatchObject({ provider: 'files', status: 'captured' });
  expect(Buffer.byteLength(canonicalJson(payload))).toBeLessThanOrEqual(maxEntryBytes);
});
