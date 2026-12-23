import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { newRunIdentity } from '@handspike/api/identity.js';
import type { JsonValue } from '@handspike/api/json.js';
import { sha256 } from '@handspike/engine/capture/files.js';
import { keyVersion, subject } from '@handspike/engine/settings/schema.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { afterEach, beforeEach, expect, test } from 'vite-plus/test';

import { openLocalLog } from '../state/log.js';
import type { LocalLog } from '../state/log.js';
import { makeScratchState } from '../state/scratch-state.js';
import {
  interruptedDetail,
  restoreInterruptedFiles,
  settleRunsAtStart,
  stoppedAtStartDetail,
} from './at-start.js';

const platform = process.platform;
const at = '2026-12-01T00:00:00.000Z';
const later = '2026-12-01T01:00:00.000Z';

let log: LocalLog;

beforeEach(() => {
  const paths = makeScratchState(process.getuid?.() ?? 0, platform);
  log = openLocalLog({ now: at, paths, platform });
});

afterEach(() => {
  log.close();
});

const append = (kind: 'operation' | 'run', payload: JsonValue) =>
  log.append({ kind, occurredAt: at, payload });

const accept = (operations: string[]) => {
  const run = newRunIdentity();
  append('run', { event: 'accepted', operations, run });
  return run;
};

const payloadsAfter = (sequence: number) =>
  log.readSince(sequence, 100).map((entry) => ({ kind: entry.kind, payload: entry.payload }));

test('a working operation fails as interrupted, one with no entry is skipped, and one ended keeps its status', () => {
  const run = accept(['a:1', 'b:1', 'c:1', 'd:1']);
  append('operation', { operation: 'a:1', run, status: 'working' });
  append('operation', { detail: 'done', operation: 'a:1', run, status: 'completed' });
  append('operation', { operation: 'b:1', run, status: 'working' });
  append('operation', { detail: 'no', operation: 'd:1', run, status: 'skipped' });
  const before = log.lastSequence();

  expect(settleRunsAtStart(log, later)).toEqual([run]);
  expect(payloadsAfter(before)).toEqual([
    {
      kind: 'operation',
      payload: {
        detail: interruptedDetail,
        interrupted: true,
        operation: 'b:1',
        run,
        status: 'failed',
      },
    },
    {
      kind: 'operation',
      payload: { detail: stoppedAtStartDetail, operation: 'c:1', run, status: 'skipped' },
    },
  ]);
  expect(log.readSince(before, 100).every((entry) => entry.occurredAt === later)).toBe(true);
  // The run's `ended` entry is the caller's, after the capture at start.
  expect(log.unendedRuns()).toEqual([run]);
});

test('every run accepted and not ended is settled, in the order accepted; ended and withdrawn ones are not', () => {
  const first = accept(['a:1']);
  const done = accept(['b:1']);
  append('operation', { operation: 'b:1', run: done, status: 'working' });
  append('operation', { detail: 'ok', operation: 'b:1', run: done, status: 'completed' });
  append('run', { event: 'ended', run: done });
  append('run', { event: 'withdrawn', run: newRunIdentity() });
  const second = accept(['c:1']);
  const before = log.lastSequence();

  expect(settleRunsAtStart(log, later)).toEqual([first, second]);
  expect(
    payloadsAfter(before).map(({ payload }) => (payload as { operation: string }).operation),
  ).toEqual(['a:1', 'c:1']);
});

test('a log with no run held logs nothing', () => {
  append('run', { event: 'withdrawn', run: newRunIdentity() });
  expect(settleRunsAtStart(log, later)).toEqual([]);
  expect(log.lastSequence()).toBe(1);
});

/** Leaves `~/<name>` as a crash in the middle of its replacement does: aside, with nothing there. */
function leftAside(home: string, name: string) {
  const path = join(home, name);
  const hash = sha256(name.split('/').at(-1)!).slice(0, 16);
  const original = join(dirname(path), `.handspike-${hash}-abc123`, 'original');
  mkdirSync(dirname(original), { recursive: true });
  writeFileSync(original, `my ${name}`, { mode: 0o600 });
  return { original, path };
}

test('each declared or monitored file that a crash left aside is put back, and said', async () => {
  const home = makeScratchDirectory('agent-start');
  const file = leftAside(home, '.profile');
  const settings = leftAside(home, '.config/editor/settings.json');
  // Withdrawn on the Hub, so only the Agent's own record still names it.
  const withdrawn = leftAside(home, '.config/old.json');
  const other = leftAside(home, '.not-declared');
  const warnings: string[] = [];
  const key = { format: 'json' as const, key: ['theme'], path: '~/.config/old.json' };
  await restoreInterruptedFiles({
    home,
    kept: [
      {
        formula: 'settings.key',
        formulaVersion: keyVersion,
        recorded: { ...key, added: {}, target: { hash: sha256('x'), kind: 'enforce' } },
        thing: `settings.key:${subject(key)}`,
      },
    ],
    scope: {
      files: ['~/.profile', '~/.missing/file'],
      keys: [{ format: 'json', key: ['theme'], path: '~/.config/editor/settings.json' }],
    },
    warn: (message) => warnings.push(message),
  });
  expect(readFileSync(file.path, 'utf8')).toBe('my .profile');
  expect(readFileSync(settings.path, 'utf8')).toBe('my .config/editor/settings.json');
  expect(readFileSync(withdrawn.path, 'utf8')).toBe('my .config/old.json');
  expect(existsSync(other.path)).toBe(false);
  expect(warnings).toHaveLength(3);
  expect(warnings[0]).toContain('~/.profile');
});

test('a file made since the crash stays, and the warning names the original', async () => {
  const home = makeScratchDirectory('agent-start');
  const { original, path } = leftAside(home, '.profile');
  writeFileSync(path, 'made since');
  const warnings: string[] = [];
  await restoreInterruptedFiles({
    home,
    kept: [],
    scope: { files: ['~/.profile'] },
    warn: (message) => warnings.push(message),
  });
  expect(readFileSync(path, 'utf8')).toBe('made since');
  expect(warnings).toEqual([expect.stringContaining(original)]);
});
