import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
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
import type { Operation } from '../formula/formula.js';
import { runOperations } from '../formula/run.js';
import { hqOperation } from './bridge.js';
import { filesFile } from './files.js';
import { builtInFormulas } from './index.js';

const home = () => mkdtempSync(join(tmpdir(), 'handspike-bridge-'));

/** A folder one below a fresh temporary folder, to hold a home and what lies beside it. */
const nodeFolder = () => join(mkdtempSync(join(tmpdir(), 'handspike-bridge-')), 'node');

/** A home two folders below a fresh temporary folder, so a `..` in a test lands inside it. */
function nodeHome(): string {
  const dir = join(nodeFolder(), 'home');
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** Runs formula operations of any kind, with the built-in formulas and no programs. */
function runFormulas(dir: string, ops: Operation[]) {
  return runOperations(
    {
      executor: scriptedExecutor(dir),
      formulas: builtInFormulas,
      backupDir: join(dir, 'backups'),
      secrets: [],
      starting: async () => {},
    },
    ops,
  );
}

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

test('a skill folder reached through a link and .. fails with the path error, and nothing is removed or backed up', async () => {
  const node = nodeFolder();
  const dir = join(node, 'home');
  const outside = join(node, 'outside');
  mkdirSync(join(outside, 'tree/sub'), { recursive: true });
  mkdirSync(join(outside, 'tree/skill'));
  writeFileSync(join(outside, 'tree/skill/SKILL.md'), 'linked');
  mkdirSync(join(dir, 'skill'), { recursive: true });
  writeFileSync(join(dir, 'skill/SKILL.md'), 'unrelated');
  symlinkSync('../outside/tree/sub', join(dir, 'link'));
  const [result] = await run(dir, [
    { kind: 'remove-skill', name: 'skill', dir: `${dir}/link/../skill` },
  ]).results;
  expect(result?.status).toBe('failed');
  expect(result?.detail).toMatch(/^EINVAL: .* has a \.\. part$/);
  expect(readFileSync(join(outside, 'tree/skill/SKILL.md'), 'utf8')).toBe('linked');
  expect(readFileSync(join(dir, 'skill/SKILL.md'), 'utf8')).toBe('unrelated');
  expect(existsSync(join(dir, 'backups'))).toBe(false);
});

test('a bridged remove-skill on a link written with a trailing slash removes and backs up the link, and leaves its folder', async () => {
  const dir = nodeHome();
  mkdirSync(join(dir, 'skills/real'), { recursive: true });
  writeFileSync(join(dir, 'skills/real/SKILL.md'), 'precious');
  symlinkSync('real', join(dir, 'skills/link'));
  const [result] = await run(dir, [{ kind: 'remove-skill', name: 'link', dir: '~/skills/link/' }])
    .results;
  expect(result?.status).toBe('completed');
  expect(readdirSync(join(dir, 'skills'))).toEqual(['real']);
  expect(readFileSync(join(dir, 'skills/real/SKILL.md'), 'utf8')).toBe('precious');
  expect(readlinkSync(join(dir, 'backups/home/skills/link'))).toBe('real');
});

test('a bridged remove-skill on a link to its own folder, written with a trailing slash, removes only the link', async () => {
  const dir = nodeHome();
  mkdirSync(join(dir, 'skills/other'), { recursive: true });
  writeFileSync(join(dir, 'skills/other/SKILL.md'), 'precious');
  symlinkSync('.', join(dir, 'skills/loop'));
  const [result] = await run(dir, [{ kind: 'remove-skill', name: 'loop', dir: '~/skills/loop/' }])
    .results;
  expect(result?.status).toBe('completed');
  expect(readdirSync(join(dir, 'skills'))).toEqual(['other']);
  expect(readFileSync(join(dir, 'skills/other/SKILL.md'), 'utf8')).toBe('precious');
  expect(readlinkSync(join(dir, 'backups/home/skills/loop'))).toBe('.');
});

test('a backup of a path with a .. part records nothing, so a later backup in its folder saves what is there', async () => {
  const dir = nodeHome();
  mkdirSync(join(dir, 'sub'));
  writeFileSync(join(dir, 'sub/f'), 'x');
  writeFileSync(join(dir, 'sub/g'), 'precious');
  const results = await run(dir, [
    { kind: 'remove-skill', name: 'f', dir: `${dir}/sub/f/..` },
    { kind: 'write-file', path: '~/sub/g', content: 'new', expectSha256: sha256('precious') },
  ]).results;
  expect(results.map((r) => r.status)).toEqual(['failed', 'completed']);
  expect(readFileSync(join(dir, 'sub/f'), 'utf8')).toBe('x');
  expect(readFileSync(join(dir, 'backups/home/sub/g'), 'utf8')).toBe('precious');
});

test('a file written through ~/L/ and then ~/L, L a link to a file, acts on the link both times', async () => {
  const dir = nodeHome();
  mkdirSync(join(dir, 'dotfiles'));
  writeFileSync(join(dir, 'dotfiles/zshrc'), 'precious');
  symlinkSync('dotfiles/zshrc', join(dir, 'L'));
  const results = await runFormulas(dir, [
    operation(filesFile, { path: '~/L/', content: 'one', replaces: null }),
    operation(hqOperation, {
      kind: 'write-file',
      path: '~/L',
      content: 'two',
      expectSha256: sha256('precious'),
    } satisfies HqOperation),
  ]);
  expect(results.map((r) => r.status)).toEqual(['failed', 'completed']);
  expect(results[0]?.detail).toContain('a symlink is at ~/L/');
  expect(readFileSync(join(dir, 'L'), 'utf8')).toBe('two');
  expect(lstatSync(join(dir, 'L')).isFile()).toBe(true);
  expect(readFileSync(join(dir, 'dotfiles/zshrc'), 'utf8')).toBe('precious');
  expect(readlinkSync(join(dir, 'backups/home/L'))).toBe('dotfiles/zshrc');
});

test('on a volume that ignores case, a file the run created is not saved when written again in another case', async (context) => {
  const dir = nodeHome();
  writeFileSync(join(dir, 'Probe'), '');
  if (!existsSync(join(dir, 'probe'))) {
    context.skip();
  }
  const results = await runFormulas(dir, [
    operation(filesFile, { path: '~/note', content: 'made by the run', replaces: null }),
    operation(hqOperation, {
      kind: 'write-file',
      path: '~/NOTE',
      content: 'second',
      expectSha256: sha256('made by the run'),
    } satisfies HqOperation),
  ]);
  expect(results.map((r) => r.status)).toEqual(['completed', 'completed']);
  expect(results[1]?.detail).not.toContain('backup');
  expect(existsSync(join(dir, 'backups/home/note'))).toBe(false);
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
