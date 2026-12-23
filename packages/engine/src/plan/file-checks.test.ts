import { chmodSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, test } from 'vite-plus/test';

import { sha256 } from '../capture/files.js';
import { capture } from '../capture/run.js';
import { files } from '../capture/sources/files.js';
import type { CaptureOutcome } from '../capture/types.js';
import { scriptedExecutor } from '../executor/scripted.js';
import { hostSchema } from '../fleet/schema.js';
import { keep } from '../formula/drift.js';
import type { KeptThing } from '../formula/drift.js';
import type { Formula } from '../formula/formula.js';
import { runOperations } from '../formula/run.js';
import { filesFile, filesLink } from '../formulas/files.js';
import { builtInFormulas } from '../formulas/index.js';
import { compose } from '../layers/compose.js';
import { captureScope } from '../layers/root.js';
import { plan } from './index.js';
import { planRun } from './run.js';

// Which drift checks a plan starts and ends for files and links, from the checks the Agent keeps.

const host = hostSchema.parse({ name: 'node-a', os: 'debian' });
const home = '/home/user';

function fleet(declared: Record<string, string>, executable: readonly string[] = []) {
  const dir = makeScratchDirectory('file-checks');
  for (const [path, text] of Object.entries(declared)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  for (const path of executable) {
    chmodSync(join(dir, path), 0o755);
  }
  return compose(dir, host);
}

const observed = (data: object, ...more: [string, CaptureOutcome][]) =>
  new Map<string, CaptureOutcome>([
    ['files', { provider: 'files', status: 'captured', summary: '', data }],
    ...more,
  ]);
const holdsAll = () => true;
const rows = (changes: Awaited<ReturnType<typeof plan>>) =>
  changes.map(({ action, item, op }) => [action, item, op?.id]);

const hash = sha256('a\n');
const file = (mode = 0o644) => ({
  executable: (mode & 0o111) !== 0,
  exists: true,
  mode,
  path: '~/a',
  sha256: hash,
});

test.each([
  ['no check', [], true],
  ['a check of other content', [{ path: '~/a', sha256: sha256('b\n') }], true],
  ['a check of a link', [{ path: '~/a', targetHash: hash }], true],
  ['a check the Agent can no longer carry out', [{ path: '~/a' }], true],
  [
    'a check of a mode that is no longer declared',
    [{ mode: 0o600, path: '~/a', sha256: hash }],
    true,
  ],
  ['a check of its content', [{ path: '~/a', sha256: hash }], false],
  ['a check of the mode a write set', [{ mode: 0o644, path: '~/a', sha256: hash }], false],
  ['an Agent that does not report its checks', undefined, false],
])('a matching file with %s', async (_what, checks, starts) => {
  const composed = await fleet({ 'layers/base/files/a': 'a\n' });
  const changes = await plan(composed, observed({ checks, files: [file()] }), undefined, home);
  expect(rows(changes)).toEqual(starts ? [['monitor', '~/a', 'files.file:~/a']] : []);
});

test('a declared mode is part of the check', async () => {
  const composed = await fleet({
    'layers/base/files.yaml': '"~/a": {mode: "0600"}\n',
    'layers/base/files/a': 'a\n',
  });
  const planned = async (check: object) =>
    plan(
      composed,
      observed({ checks: [{ path: '~/a', sha256: hash, ...check }], files: [file(0o600)] }),
      undefined,
      home,
    );
  expect(rows(await planned({}))).toEqual([['monitor', '~/a', 'files.file:~/a']]);
  expect(await planned({ mode: 0o600 })).toEqual([]);
});

test('a check of an executable file keeps the mode it found, and the plan after it is empty', async () => {
  const composed = await fleet({ 'layers/base/files/tool': '#!/bin/sh\n' }, [
    'layers/base/files/tool',
  ]);
  const node = makeScratchDirectory('home');
  const at = join(node, 'tool');
  writeFileSync(at, '#!/bin/sh\n');
  chmodSync(at, 0o700);
  const kept = new Map<string, KeptThing>();
  const capturedNow = async () => {
    const outcomes = await capture([files], {
      env: {},
      executor: scriptedExecutor(node),
      files: captureScope(composed).files ?? [],
      home: node,
      host,
      kept: [...kept.values()],
      memo: async (_key, read) => read(),
      run: async () => undefined,
      signal: new AbortController().signal,
    });
    return new Map(outcomes.map((outcome) => [outcome.provider, outcome]));
  };
  const run = planRun(await plan(composed, await capturedNow(), undefined, node));
  const [result] = await runOperations(
    {
      backupDir: join(makeScratchDirectory('backup'), 'b'),
      ended: (_result, _index, each) => {
        if (each.kind === 'record') {
          kept.set(run[0]!.id, { ...each, thing: run[0]!.id });
        }
      },
      executor: scriptedExecutor(node),
      formulas: builtInFormulas,
      secrets: [],
      starting: async () => {},
    },
    run,
  );
  expect(result).toMatchObject({ detail: 'already holds', status: 'completed' });
  expect(statSync(at).mode & 0o777).toBe(0o700);
  expect(kept.get('files.file:~/tool')?.recorded).toMatchObject({ mode: 0o700 });
  expect(await plan(composed, await capturedNow(), undefined, node)).toEqual([]);
});

test('capture reports the checks kept for files and links, and by path alone one of another version', async () => {
  const row = (formula: Formula, inputs: object, version: number) => {
    const each = keep(formula, { path: '~/a', replaces: null, ...inputs }, null, home);
    return { ...(each as Extract<typeof each, { kind: 'record' }>), formulaVersion: version };
  };
  const captured = async (kept: readonly KeptThing[] | undefined) => {
    const [outcome] = await capture([files], {
      env: {},
      executor: scriptedExecutor(makeScratchDirectory('home')),
      files: [],
      home,
      host,
      kept,
      memo: async (_key, read) => read(),
      run: async () => undefined,
      signal: new AbortController().signal,
    });
    return (outcome as { data: { checks?: unknown } }).data;
  };
  const current = row(filesFile, { content: 'a\n' }, filesFile.version);
  expect(
    await captured([
      { ...current, thing: 'files.file:~/a' },
      { ...current, formulaVersion: filesFile.version - 1, thing: 'files.file:~/b' },
      {
        ...row(filesLink as Formula, { target: '/t' }, filesLink.version),
        thing: 'files.link:~/c',
      },
      { ...current, formula: 'brew.formula', thing: 'brew.formula:jq' },
    ]),
  ).toEqual({
    checks: [
      { path: '~/a', sha256: hash },
      { path: '~/b' },
      { path: '~/c', targetHash: sha256('/t') },
    ],
    files: [],
  });
  expect(await captured(undefined)).toEqual({ files: [] });
});

test('a check of a path no longer declared ends, only on an Agent that holds the retirement', async () => {
  const composed = await fleet({ 'layers/base/files/a': 'a\n' });
  const observations = observed({
    checks: [{ path: '~/a', sha256: hash }, { path: '~/gone' }],
    files: [file()],
  });
  const planned = async (holds: () => boolean) =>
    plan(composed, observations, undefined, home, undefined, undefined, holds);
  expect(rows(await planned(holdsAll))).toEqual([['remove', '~/gone', 'files.retire:~/gone']]);
  expect(await planned(() => false)).toEqual([]);
});

const recipe = {
  'layers/base/recipes.yaml': `recipes:
  source:
    steps: {clone: {check: test -d src, apply: mkdir src}}
    expose: {dir: {value: "~/src", requires: [clone]}}
  app:
    inputs: [dir]
    files: {"\${dir}/old": {state: absent}}
use:
  source: {recipe: source}
  app: {recipe: app, with: {dir: {ref: source.dir}}}
`,
};

test('an absent path a step may fill is still removed, though a check of it is left', async () => {
  const observations = observed({ checks: [{ path: '~/src/old' }], files: [] });
  const changes = await plan(await fleet(recipe), observations, undefined, home);
  const removal = changes.find(({ item }) => item === '~/src/old')!;
  expect(removal.checkOnly).toBeUndefined();
  expect(removal.detail).toBe('remove what a step it waits for creates here (backed up)');
  expect(removal.op).toMatchObject({
    inputs: { mayAppear: true },
    requires: ['scripts.step:source.clone'],
  });
});
