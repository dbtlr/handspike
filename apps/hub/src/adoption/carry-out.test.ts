import { join } from 'node:path';

import { newRunIdentity, nodeIdentitySchema } from '@handspike/api/identity.js';
import type { Executor } from '@handspike/engine/executor/executor.js';
import { createLocalExecutor } from '@handspike/engine/executor/local.js';
import type { Formula } from '@handspike/engine/formula/formula.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { beforeEach, expect, test } from 'vite-plus/test';
import { z } from 'zod';

import { hubRunStore } from '../database/hub-runs.js';
import type { HubOperation, HubRunStore } from '../database/hub-runs.js';
import { openDatabase } from '../database/open.js';
import { carryOutHubRun, redactSecrets } from './carry-out.js';
import type { HubRunContext, HubRunStep } from './carry-out.js';

// A run the Hub carries out itself, on a real database and a real folder, with a formula that
// writes one file: what is recorded, in which order, and what a failure skips.

const nodeA = nodeIdentitySchema.parse('node-a');
const secret = 'bootstrap-password-1';

let store: HubRunStore;
let home = '';
let executor: Executor;
let clock = 0;

// Writes `text` to `~/<name>`; fails its apply when `text` is `fail`, echoing the secret.
const fileFormula: Formula<{ name: string; text: string }, { text: string | null }> = {
  async apply(ctx, inputs) {
    if (inputs.text === 'fail') {
      return { detail: `could not write, password ${secret}`, ok: false };
    }
    await ctx.executor.writeFile(join(ctx.executor.home, inputs.name), inputs.text, 0o600);
    return { detail: 'wrote it', ok: true };
  },
  check: (inputs, found) => found.text === inputs.text,
  describe: (inputs) => `write ${inputs.name}`,
  inputs: z.strictObject({ name: z.string(), text: z.string() }),
  name: 'test.file',
  privilege: 'user',
  async probe(ctx, inputs) {
    const bytes = await ctx.executor.readFile(join(ctx.executor.home, inputs.name));
    return {
      found: { text: bytes === null ? null : new TextDecoder().decode(bytes) },
      known: true,
    };
  },
  subject: (inputs) => inputs.name,
  version: 1,
};

const meta = (operation: string, extra: Partial<HubOperation> = {}): HubOperation => ({
  account: 'user',
  attended: false,
  barrier: false,
  formula: 'test.file',
  formulaVersion: 1,
  login: 'hub',
  operation,
  requires: [],
  ...extra,
});

// The runner holds an operation's id to `<formula>:<subject>`, so `one` is `test.file:one`.
const step = (name: string, text: string, extra: Partial<HubOperation> = {}): HubRunStep => ({
  executor: async () => executor,
  inputs: async () => ({ name, text }),
  meta: meta(`test.file:${name}`, extra),
});

const context = (): HubRunContext => ({
  backupStamp: 'stamp',
  formulas: new Map<string, Formula>([['test.file', fileFormula]]),
  now: () => new Date(Date.UTC(2026, 11, 2, 12) + clock++).toISOString(),
  secrets: () => [secret],
  store,
});

beforeEach(() => {
  const scratch = makeScratchDirectory('carry-out-');
  store = hubRunStore(openDatabase(join(scratch, 'hub.db')));
  home = join(scratch, 'home');
  executor = createLocalExecutor(home, async () => undefined);
  clock = 0;
});

test('every operation completes in order, and the run ends', async () => {
  const record = await carryOutHubRun(context(), nodeA, newRunIdentity(), [
    step('one', 'a'),
    step('two', 'b', { requires: ['test.file:one'] }),
  ]);
  expect(record.operations.map((each) => each.status)).toEqual(['completed', 'completed']);
  expect(record.endedAt).toBeDefined();
});

test('a failed operation skips what requires it, and the rest carries on', async () => {
  const record = await carryOutHubRun(context(), nodeA, newRunIdentity(), [
    step('one', 'fail'),
    step('two', 'b', { requires: ['test.file:one'] }),
    step('three', 'c'),
  ]);
  expect(record.operations.map((each) => [each.status, each.detail])).toEqual([
    ['failed', expect.not.stringContaining(secret)],
    ['skipped', expect.stringContaining('requires test.file:one')],
    ['completed', expect.any(String)],
  ]);
});

test('a failed barrier or attended operation skips everything after it', async () => {
  for (const kind of [{ barrier: true }, { attended: true }]) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- each case is its own run.
    const record = await carryOutHubRun(context(), nodeA, newRunIdentity(), [
      step('one', 'fail', kind),
      step('two', 'b'),
    ]);
    expect(record.operations[1]).toMatchObject({
      detail: expect.stringContaining('test.file:one failed'),
      status: 'skipped',
    });
  }
});

test('an executor that cannot be opened fails its operation, with the secret redacted', async () => {
  const record = await carryOutHubRun(context(), nodeA, newRunIdentity(), [
    {
      ...step('one', 'a'),
      executor: async () => {
        throw new Error(`login refused for password ${secret}`);
      },
    },
  ]);
  expect(record.operations[0]?.status).toBe('failed');
  expect(record.operations[0]?.detail).toMatch(/login refused/u);
  expect(record.operations[0]?.detail).not.toContain(secret);
});

test('a throw’s message is redacted as text too, beyond the secrets the run names', async () => {
  const credential = `hs_agent_${'A'.repeat(43)}`;
  const record = await carryOutHubRun(context(), nodeA, newRunIdentity(), [
    {
      ...step('one', 'a'),
      inputs: async () => {
        throw new Error(`no pairing for ${credential}\nTOKEN=abcdefgh12345678`);
      },
    },
  ]);
  expect(record.operations[0]?.detail).toContain('no pairing');
  expect(record.operations[0]?.detail).not.toContain('abcdefgh12345678');
  expect(record.operations[0]?.detail).not.toContain(credential);
});

test('an operation is working while it runs, and its completion hook runs before the next', async () => {
  const run = newRunIdentity();
  const seen: string[] = [];
  await carryOutHubRun(context(), nodeA, run, [
    {
      ...step('one', 'a'),
      completed: async () => {
        seen.push(`completed: ${String(store.get(run)?.operations[1]?.status)}`);
      },
      inputs: async () => {
        seen.push(`inputs: ${String(store.get(run)?.operations[0]?.status)}`);
        return { name: 'one', text: 'a' };
      },
    },
    step('two', 'b'),
  ]);
  expect(seen).toEqual(['inputs: working', 'completed: pending']);
});

test('redactSecrets removes every form of a secret and leaves short values alone', () => {
  expect(redactSecrets(String.raw`a "pass\"word" b`, ['pass"word'])).not.toContain('pass');
  expect(redactSecrets('abc', ['abc'])).toBe('abc');
});

test('an operation whose completion the Hub cannot record fails, and stops the run when attended', async () => {
  const record = await carryOutHubRun(context(), nodeA, newRunIdentity(), [
    {
      ...step('one', 'a', { attended: true }),
      completed: async () => {
        throw new Error(`database is locked, password ${secret}`);
      },
    },
    step('two', 'b'),
  ]);
  expect(record.operations[0]?.status).toBe('failed');
  expect(record.operations[0]?.detail).toMatch(/could not record it: database is locked/u);
  expect(record.operations[0]?.detail).not.toContain(secret);
  expect(record.operations[1]?.status).toBe('skipped');
});
