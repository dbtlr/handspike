import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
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

test('a bridged id names the kind and a hash of the operation key, never its contents', () => {
  const write = (content: string): HqOperation => ({
    kind: 'write-file',
    path: '~/.zshrc',
    content,
    expectSha256: null,
  });
  const a = operation(hqOperation, write('export API_TOKEN=abc123def456\n'));
  const b = operation(hqOperation, write('other\n'));
  expect(a.id).toMatch(/^hq\.operation:write-file:[0-9a-f]{16}$/);
  expect(a.id).not.toContain('abc123def456');
  expect(a.id).not.toBe(b.id);
});

test('a bridged id does not depend on the order of the operation keys', () => {
  const inOrder: HqOperation = { kind: 'brew-tap', tap: 'me/tools', url: 'https://example.com' };
  const reordered = JSON.parse(
    '{"url":"https://example.com","tap":"me/tools","kind":"brew-tap"}',
  ) as HqOperation;
  expect(operation(hqOperation, reordered).id).toBe(operation(hqOperation, inOrder).id);
});

test('a bridged operation is described as hq described it', () => {
  const brew: HqOperation = { kind: 'brew-install', formulae: ['jq', 'fd'] };
  const op = operation(hqOperation, brew);
  expect(op.id).toMatch(/^hq\.operation:brew-install:[0-9a-f]{16}$/);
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

test('a bridged operation that fails fails, and so does one hq skipped short of its state', async () => {
  const dir = home();
  writeFileSync(join(dir, '.zshrc'), 'edited\n');
  writeFileSync(join(dir, 'build'), 'rebuilt\n');
  const results = await run(
    dir,
    [
      { kind: 'write-file', path: '~/.zshrc', content: 'new\n', expectSha256: sha256('old\n') },
      {
        kind: 'install-file',
        path: '~/.local/bin/tool',
        source: join(dir, 'build'),
        sha256: sha256('built\n'),
        mode: 0o755,
      },
      { kind: 'brew-install', formulae: ['jq'] },
    ],
    { brew: () => ({ code: 1, stdout: '', stderr: 'Error: no such formula' }) },
  ).results;
  expect(results.map((r) => [r.status, r.detail])).toEqual([
    ['failed', 'changed since the plan; run handspike plan again'],
    ['failed', 'the build changed since the plan; run handspike plan again'],
    ['failed', 'Error: no such formula'],
  ]);
  expect(readFileSync(join(dir, '.zshrc'), 'utf8')).toBe('edited\n');
  expect(existsSync(join(dir, '.local/bin/tool'))).toBe(false);
});

test('a skill hq found already gone completes, saying it was skipped', async () => {
  const dir = home();
  const [result] = await run(dir, [
    { kind: 'remove-skill', name: 'old', dir: '~/.claude/skills/old' },
  ]).results;
  expect([result?.status, result?.detail]).toEqual(['completed', 'skipped: already gone']);
});

test('a skill whose folder is reached through a link and .. is backed up from where the filesystem finds it', async () => {
  const dir = home();
  const outside = home();
  mkdirSync(join(outside, 'tree/sub'), { recursive: true });
  mkdirSync(join(outside, 'tree/skill'));
  writeFileSync(join(outside, 'tree/skill/SKILL.md'), 'linked');
  symlinkSync(join(outside, 'tree/sub'), join(dir, 'link'));
  // What the text would name once `..` removed `link`: an unrelated skill.
  mkdirSync(join(dir, 'skill'));
  writeFileSync(join(dir, 'skill/SKILL.md'), 'unrelated');
  const [result] = await run(dir, [
    { kind: 'remove-skill', name: 'skill', dir: `${dir}/link/../skill` },
  ]).results;
  expect(result?.status).toBe('completed');
  expect(existsSync(join(outside, 'tree/skill'))).toBe(false);
  const saved = join(dir, 'backups/root', realpathSync(outside).slice(1), 'tree/skill');
  expect(readFileSync(join(saved, 'SKILL.md'), 'utf8')).toBe('linked');
  expect(existsSync(join(dir, 'backups/home/skill'))).toBe(false);
  expect(readFileSync(join(dir, 'skill/SKILL.md'), 'utf8')).toBe('unrelated');
});

test('a clone hq found already there completes, saying it was skipped', async () => {
  const dir = home();
  mkdirSync(join(dir, 'workspaces/app'), { recursive: true });
  const { executor, results } = run(dir, [
    {
      kind: 'git-clone',
      remote: 'https://example.com/app.git',
      dir: '~/workspaces/app',
      branch: null,
      trust: true,
    },
  ]);
  const [result] = await results;
  expect([result?.status, result?.detail]).toEqual([
    'completed',
    'skipped: the folder already exists',
  ]);
  expect(executor.calls).toEqual([]);
});

test('a clone whose dir holds a file, not a folder, fails, and what requires it is skipped', async () => {
  const dir = home();
  mkdirSync(join(dir, 'workspaces'));
  writeFileSync(join(dir, 'workspaces/app'), 'not a repository');
  const clone = operation(hqOperation, {
    kind: 'git-clone',
    remote: 'https://example.com/app.git',
    dir: '~/workspaces/app',
    branch: null,
    trust: true,
  } satisfies HqOperation);
  const trust = operation(
    hqOperation,
    { kind: 'mise-trust', dir: '~/workspaces/app' } satisfies HqOperation,
    [clone.id],
  );
  const executor = scriptedExecutor(dir);
  const results = await runOperations(
    {
      executor,
      formulas: builtInFormulas,
      backupDir: join(dir, 'backups'),
      secrets: [],
      starting: async () => {},
    },
    [clone, trust],
  );
  expect(results.map((r) => r.status)).toEqual(['failed', 'skipped']);
  expect(results[0]?.detail).toContain('file');
  expect(results[0]?.detail).toContain('~/workspaces/app');
  expect(executor.calls).toEqual([]);
});

test('a clone whose dir is a link to a folder completes, as hq found it there', async () => {
  const dir = home();
  mkdirSync(join(dir, 'repos/app'), { recursive: true });
  mkdirSync(join(dir, 'workspaces'));
  symlinkSync(join(dir, 'repos/app'), join(dir, 'workspaces/app'));
  const [result] = await run(dir, [
    {
      kind: 'git-clone',
      remote: 'https://example.com/app.git',
      dir: '~/workspaces/app',
      branch: null,
      trust: true,
    },
  ]).results;
  expect(result?.status).toBe('completed');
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
