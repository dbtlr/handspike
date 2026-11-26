import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { expect, test } from 'vite-plus/test';

import type { Operation as HqOperation } from '../apply/ops.js';
import { sha256 } from '../capture/files.js';
import { scriptedExecutor } from '../executor/scripted.js';
import type { ScriptedProgram } from '../executor/scripted.js';
import { operation } from '../formula/formula.js';
import { runOperations } from '../formula/run.js';
import { hqOperation } from './bridge.js';
import { builtInFormulas } from './index.js';

const home = () => mkdtempSync(join(tmpdir(), 'handspike-bridge-'));

function run(dir: string, ops: HqOperation[], programs: Record<string, ScriptedProgram> = {}) {
  const executor = scriptedExecutor(dir, programs);
  return {
    executor,
    results: runOperations(
      {
        executor,
        formulas: builtInFormulas,
        backupDir: join(dir, 'backups'),
        secrets: [],
        starting: async () => {},
      },
      ops.map((op) => operation(hqOperation, op)),
    ),
  };
}

test('a bridged operation is named by its operation key and described as hq described it', () => {
  const brew: HqOperation = { kind: 'brew-install', formulae: ['jq', 'fd'] };
  const op = operation(hqOperation, brew);
  expect(op.id).toBe('hq.operation:brew-install');
  expect(op.inputs).toEqual(brew);
  expect(hqOperation.describe(brew)).toBe('brew install jq fd');
  expect(() => operation(hqOperation, { kind: 'nonsense' } as unknown as HqOperation)).toThrow();
});

test('a bridged operation runs hq code once, and done completes it', async () => {
  const dir = home();
  writeFileSync(join(dir, '.zshrc'), 'old\n');
  const { executor, results } = run(
    dir,
    [
      { kind: 'write-file', path: '~/.zshrc', content: 'new\n', expectSha256: sha256('old\n') },
      { kind: 'brew-install', formulae: ['jq'] },
    ],
    { brew: () => ({ code: 0, stdout: '', stderr: '' }) },
  );
  expect((await results).map((r) => [r.operation, r.status, r.detail])).toEqual([
    ['write ~/.zshrc', 'completed', 'wrote 4 bytes; backup in ~/backups/home/.zshrc'],
    ['brew install jq', 'completed', ''],
  ]);
  expect(readFileSync(join(dir, '.zshrc'), 'utf8')).toBe('new\n');
  expect(executor.calls).toEqual([['brew', 'install', 'jq']]);
});

test('a bridged operation that fails fails, and one hq skipped completes, saying it was skipped', async () => {
  const dir = home();
  writeFileSync(join(dir, '.zshrc'), 'edited\n');
  const results = await run(
    dir,
    [
      { kind: 'write-file', path: '~/.zshrc', content: 'new\n', expectSha256: sha256('old\n') },
      { kind: 'brew-install', formulae: ['jq'] },
    ],
    { brew: () => ({ code: 1, stdout: '', stderr: 'Error: no such formula' }) },
  ).results;
  expect(results.map((r) => [r.status, r.detail])).toEqual([
    ['completed', 'skipped: changed since the plan; run handspike plan again'],
    ['failed', 'Error: no such formula'],
  ]);
  expect(readFileSync(join(dir, '.zshrc'), 'utf8')).toBe('edited\n');
});

test('what one run applied is not true for the next run', async () => {
  const dir = home();
  const calls: string[] = [];
  const programs = {
    brew: (args: readonly string[]) => (
      calls.push(args.join(' ')),
      { code: 0, stdout: '', stderr: '' }
    ),
  };
  await run(dir, [{ kind: 'brew-install', formulae: ['jq'] }], programs).results;
  await run(dir, [{ kind: 'brew-install', formulae: ['jq'] }], programs).results;
  expect(calls).toEqual(['install jq', 'install jq']);
  expect(existsSync(join(dir, 'backups'))).toBe(false);
});
