import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, test } from 'vite-plus/test';

import type { Executor } from '../executor/executor.js';
import { scriptedExecutor } from '../executor/scripted.js';
import { recheckOf, recordOf } from '../formula/drift-testing.js';
import { keep } from '../formula/drift.js';
import { operation } from '../formula/formula.js';
import type { Formula, Operation } from '../formula/formula.js';
import { runOperations } from '../formula/run.js';
import { SKILL_MARKER } from '../harness/adapter.js';
import { builtInFormulas } from './index.js';
import { readFolder, skillsFolder } from './skillfolder.js';

const home = () => realpathSync(makeScratchDirectory('skillfolder'));

function run(dir: string, ops: Operation[]) {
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

const b64 = (text: string) => Buffer.from(text).toString('base64');

const install = (name: string, files: Record<string, string>, root = '~/.claude/skills') =>
  operation(skillsFolder, {
    state: 'present',
    dir: `${root}/${name}`,
    name,
    files: Object.fromEntries(Object.entries(files).map(([path, text]) => [path, b64(text)])),
  });

const remove = (name: string, root = '~/.claude/skills') =>
  operation(skillsFolder, { state: 'absent', dir: `${root}/${name}`, name });

/** A skill folder on disk, with handspike's marker when `managed`. */
function folder(path: string, files: Record<string, string>, managed: boolean) {
  mkdirSync(path, { recursive: true });
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(path, name, '..'), { recursive: true });
    writeFileSync(join(path, name), text);
  }
  if (managed) {
    writeFileSync(join(path, SKILL_MARKER), 'marker\n');
  }
}

const backups = (dir: string) => existsSync(join(dir, 'backups'));

test('skills.folder is a user formula whose id is the folder', () => {
  expect(install('foo', { 'SKILL.md': 'a' }).id).toBe('skills.folder:~/.claude/skills/foo');
  expect(remove('foo').id).toBe('skills.folder:~/.claude/skills/foo');
  expect([skillsFolder.privilege, skillsFolder.version]).toEqual(['user', 2]);
  expect(skillsFolder.describe(install('foo', {}).inputs as never)).toBe(
    'install skill foo into ~/.claude/skills/foo',
  );
  expect(skillsFolder.describe(remove('foo').inputs as never)).toBe(
    'remove skill foo from ~/.claude/skills/foo',
  );
  expect(() =>
    operation(skillsFolder, { state: 'absent', dir: '/abs/foo', name: 'foo' }),
  ).toThrow();
  expect(() =>
    operation(skillsFolder, { state: 'absent', dir: '~/a/../foo', name: 'foo' }),
  ).toThrow();
});

test('present: a missing folder is staged and moved in with the files and handspike marker', async () => {
  const dir = home();
  const [result] = await run(dir, [install('foo', { 'SKILL.md': 'hi', 'sub/x.txt': 'x' })]);
  expect(result?.status).toBe('completed');
  const target = join(dir, '.claude/skills/foo');
  expect(readFileSync(join(target, 'SKILL.md'), 'utf8')).toBe('hi');
  expect(readFileSync(join(target, 'sub/x.txt'), 'utf8')).toBe('x');
  expect(existsSync(join(target, SKILL_MARKER))).toBe(true);
  // No staging folder is left beside it.
  expect(readdirSync(join(dir, '.claude/skills'))).toEqual(['foo']);
  expect(backups(dir)).toBe(false);
});

test('present: a marked folder with the same files already holds, and nothing is touched', async () => {
  const dir = home();
  folder(join(dir, '.claude/skills/foo'), { 'SKILL.md': 'hi' }, true);
  const [result] = await run(dir, [install('foo', { 'SKILL.md': 'hi' })]);
  expect(result).toMatchObject({ status: 'completed', detail: 'already holds' });
  expect(backups(dir)).toBe(false);
});

test('present: a marked folder with other files is backed up, then replaced', async () => {
  const dir = home();
  folder(join(dir, '.claude/skills/foo'), { 'SKILL.md': 'old', 'gone.md': 'g' }, true);
  const [result] = await run(dir, [install('foo', { 'SKILL.md': 'new' })]);
  expect(result?.status).toBe('completed');
  expect(result?.detail).toContain('backup in ');
  const target = join(dir, '.claude/skills/foo');
  expect(readFileSync(join(target, 'SKILL.md'), 'utf8')).toBe('new');
  expect(existsSync(join(target, 'gone.md'))).toBe(false);
  const saved = join(dir, 'backups');
  expect(existsSync(saved)).toBe(true);
});

test('present: an unmarked copy with the same files is reinstalled once, so a later removal knows it', async () => {
  const dir = home();
  folder(join(dir, '.claude/skills/foo'), { 'SKILL.md': 'hi' }, false);
  const [result] = await run(dir, [install('foo', { 'SKILL.md': 'hi' })]);
  expect(result?.status).toBe('completed');
  expect(result?.detail).not.toBe('already holds');
  expect(existsSync(join(dir, '.claude/skills/foo', SKILL_MARKER))).toBe(true);
  expect(backups(dir)).toBe(true);
});

test('present: a file name that is not a name inside the folder fails with the old folder untouched', async () => {
  const dir = home();
  folder(join(dir, '.claude/skills/foo'), { 'SKILL.md': 'old' }, true);
  for (const bad of ['../escape', '/abs', 'a//b', './x', 'trailing/', '']) {
    const [result] = await run(dir, [install('foo', { 'SKILL.md': 'new', [bad]: 'x' })]);
    expect(result?.status).toBe('failed');
    expect(readFileSync(join(dir, '.claude/skills/foo/SKILL.md'), 'utf8')).toBe('old');
    expect(readdirSync(join(dir, '.claude/skills'))).toEqual(['foo']);
    expect(backups(dir)).toBe(false);
  }
  expect(existsSync(join(dir, '.claude/escape'))).toBe(false);
});

test('present: a symbolic link into another harness folder is an unknown shape and the target is untouched', async () => {
  const dir = home();
  folder(join(dir, '.codex/skills/foo'), { 'SKILL.md': 'codex' }, true);
  mkdirSync(join(dir, '.claude/skills'), { recursive: true });
  symlinkSync(join(dir, '.codex/skills/foo'), join(dir, '.claude/skills/foo'));
  const [result] = await run(dir, [install('foo', { 'SKILL.md': 'new' })]);
  expect(result?.status).toBe('failed');
  expect(result?.detail).toContain('skills.folder does not know this shape');
  expect(result?.detail).toContain('symbolic link');
  expect(readFileSync(join(dir, '.codex/skills/foo/SKILL.md'), 'utf8')).toBe('codex');
  expect(existsSync(join(dir, 'backups'))).toBe(false);
});

test('present: a link into the shared skills folder is an unknown shape too, but a link elsewhere is replaced', async () => {
  const dir = home();
  folder(join(dir, '.agents/skills/foo'), { 'SKILL.md': 'shared' }, false);
  mkdirSync(join(dir, '.claude/skills'), { recursive: true });
  symlinkSync('../../.agents/skills/foo', join(dir, '.claude/skills/foo'));
  const [shared] = await run(dir, [install('foo', { 'SKILL.md': 'new' })]);
  expect(shared?.status).toBe('failed');
  expect(readFileSync(join(dir, '.agents/skills/foo/SKILL.md'), 'utf8')).toBe('shared');

  const other = home();
  folder(join(other, 'workspace/foo'), { 'SKILL.md': 'mine' }, false);
  mkdirSync(join(other, '.claude/skills'), { recursive: true });
  symlinkSync(join(other, 'workspace/foo'), join(other, '.claude/skills/foo'));
  const [replaced] = await run(other, [install('foo', { 'SKILL.md': 'new' })]);
  expect(replaced?.status).toBe('completed');
  expect(readFileSync(join(other, 'workspace/foo/SKILL.md'), 'utf8')).toBe('mine');
  expect(readFileSync(join(other, '.claude/skills/foo/SKILL.md'), 'utf8')).toBe('new');
});

test('present: a file where the folder belongs is an unknown shape', async () => {
  const dir = home();
  mkdirSync(join(dir, '.claude/skills'), { recursive: true });
  writeFileSync(join(dir, '.claude/skills/foo'), 'a file');
  const [result] = await run(dir, [install('foo', { 'SKILL.md': 'new' })]);
  expect(result?.status).toBe('failed');
  expect(readFileSync(join(dir, '.claude/skills/foo'), 'utf8')).toBe('a file');
});

test('absent: a marked folder is backed up and removed', async () => {
  const dir = home();
  folder(join(dir, '.claude/skills/foo'), { 'SKILL.md': 'hi' }, true);
  const [result] = await run(dir, [remove('foo')]);
  expect(result?.status).toBe('completed');
  expect(result?.detail).toContain('backup in ');
  expect(existsSync(join(dir, '.claude/skills/foo'))).toBe(false);
  expect(existsSync(join(dir, 'backups'))).toBe(true);
});

test('absent: nothing at the folder already holds', async () => {
  const dir = home();
  const [result] = await run(dir, [remove('foo')]);
  expect(result).toMatchObject({ status: 'completed', detail: 'already holds' });
});

test('absent: a folder without the handspike marker is an unknown shape and is left alone', async () => {
  const dir = home();
  folder(join(dir, '.claude/skills/foo'), { 'SKILL.md': 'someone else' }, false);
  const [result] = await run(dir, [remove('foo')]);
  expect(result?.status).toBe('failed');
  expect(result?.detail).toContain('skills.folder does not know this shape');
  expect(readFileSync(join(dir, '.claude/skills/foo/SKILL.md'), 'utf8')).toBe('someone else');
  expect(existsSync(join(dir, 'backups'))).toBe(false);
});

test('absent: a folder or a link named like the marker is not the marker, and the folder is left alone', async () => {
  for (const marker of ['folder', 'link'] as const) {
    const dir = home();
    folder(join(dir, '.claude/skills/foo'), { 'SKILL.md': 'someone else' }, false);
    if (marker === 'folder') {
      mkdirSync(join(dir, '.claude/skills/foo', SKILL_MARKER));
    } else {
      symlinkSync('nowhere', join(dir, '.claude/skills/foo', SKILL_MARKER));
    }
    const [result] = await run(dir, [remove('foo')]);
    expect(result?.status, marker).toBe('failed');
    expect(readFileSync(join(dir, '.claude/skills/foo/SKILL.md'), 'utf8'), marker).toBe(
      'someone else',
    );
  }
});

test('two harness skills folders that are links to one folder elsewhere are both an unknown shape', async () => {
  const dir = home();
  mkdirSync(join(dir, 'dotfiles/skills'), { recursive: true });
  for (const harness of ['.claude', '.codex']) {
    mkdirSync(join(dir, harness));
    symlinkSync(join(dir, 'dotfiles/skills'), join(dir, harness, 'skills'));
  }
  folder(join(dir, 'dotfiles/skills/foo'), { 'SKILL.md': 'old' }, true);
  const results = await run(dir, [
    install('foo', { 'SKILL.md': 'claude only' }),
    remove('foo', '~/.codex/skills'),
  ]);
  expect(results.map((r) => r.status)).toEqual(['failed', 'failed']);
  expect(readFileSync(join(dir, 'dotfiles/skills/foo/SKILL.md'), 'utf8')).toBe('old');
});

test('absent: a symbolic link, even to a marked folder, is an unknown shape', async () => {
  const dir = home();
  folder(join(dir, '.codex/skills/foo'), { 'SKILL.md': 'codex' }, true);
  mkdirSync(join(dir, '.claude/skills'), { recursive: true });
  symlinkSync(join(dir, '.codex/skills/foo'), join(dir, '.claude/skills/foo'));
  const [result] = await run(dir, [remove('foo')]);
  expect(result?.status).toBe('failed');
  expect(existsSync(join(dir, '.codex/skills/foo/SKILL.md'))).toBe(true);
});

test('absent: a symbolic link that leads outside every skills folder is an unknown shape too', async () => {
  const dir = home();
  folder(join(dir, 'workspace/foo'), { 'SKILL.md': 'mine' }, true);
  mkdirSync(join(dir, '.claude/skills'), { recursive: true });
  symlinkSync(join(dir, 'workspace/foo'), join(dir, '.claude/skills/foo'));
  const [result] = await run(dir, [remove('foo')]);
  expect(result?.status).toBe('failed');
  expect(result?.detail).toContain('skills.folder does not know this shape');
  expect(lstatSync(join(dir, '.claude/skills/foo')).isSymbolicLink()).toBe(true);
  expect(readFileSync(join(dir, 'workspace/foo/SKILL.md'), 'utf8')).toBe('mine');
  expect(backups(dir)).toBe(false);
});

test('the folder must be the named skill in a harness skills folder', () => {
  const files = { 'SKILL.md': b64('x') };
  for (const dir of [
    '~/.ssh',
    '~/.claude/skills',
    '~/Documents/foo',
    '~/.claude/skills/bar',
    '~/.claude/skills/foo/inner',
    '~/.agents/skills/foo',
  ]) {
    expect(
      () => operation(skillsFolder, { state: 'present', dir, name: 'foo', files }),
      dir,
    ).toThrow();
    expect(() => operation(skillsFolder, { state: 'absent', dir, name: 'foo' }), dir).toThrow();
  }
  for (const root of ['~/.claude/skills', '~/.codex/skills', '~/.config/opencode/skills']) {
    expect(operation(skillsFolder, { state: 'absent', dir: `${root}/foo`, name: 'foo' }).id).toBe(
      `skills.folder:${root}/foo`,
    );
  }
});

test('a run handed a whole skills folder as the skill fails it, with every skill in it intact', async () => {
  const dir = home();
  folder(join(dir, '.claude/skills/other'), { 'SKILL.md': 'another skill' }, false);
  const op: Operation = {
    id: 'skills.folder:~/.claude/skills',
    formula: skillsFolder.name,
    formulaVersion: skillsFolder.version,
    inputs: {
      state: 'present',
      dir: '~/.claude/skills',
      name: 'foo',
      files: { 'SKILL.md': b64('x') },
    },
    requires: [],
  };
  const [result] = await run(dir, [op]);
  expect(result?.status).toBe('failed');
  expect(readFileSync(join(dir, '.claude/skills/other/SKILL.md'), 'utf8')).toBe('another skill');
});

test('a file named like the handspike marker is rejected, since the folder would never verify', () => {
  expect(() => install('foo', { 'SKILL.md': 'x', [SKILL_MARKER]: 'y' })).toThrow();
});

test('a write that fails leaves the old folder whole and no staging folder beside it', async () => {
  const dir = home();
  folder(join(dir, '.claude/skills/foo'), { 'SKILL.md': 'old' }, true);
  const base = scriptedExecutor(dir);
  let writes = 0;
  const executor: Executor = {
    ...base,
    writeFile: async (path, content, mode) => {
      writes += 1;
      if (writes === 2) {
        throw new Error('disk full');
      }
      return base.writeFile(path, content, mode);
    },
  };
  const [result] = await runOperations(
    {
      executor,
      formulas: builtInFormulas,
      backupDir: join(dir, 'backups'),
      secrets: [],
      starting: async () => {},
    },
    [install('foo', { 'SKILL.md': 'new', 'b.md': 'b' })],
  );
  expect(result?.status).toBe('failed');
  expect(readFileSync(join(dir, '.claude/skills/foo/SKILL.md'), 'utf8')).toBe('old');
  expect(readdirSync(join(dir, '.claude/skills'))).toEqual(['foo']);
});

test('a harness skills folder that is a link to another skills folder is an unknown shape under its own id', async () => {
  for (const target of ['.claude/skills', '.agents/skills']) {
    const dir = home();
    mkdirSync(join(dir, target), { recursive: true });
    mkdirSync(join(dir, '.codex'));
    symlinkSync(join(dir, target), join(dir, '.codex/skills'));
    folder(join(dir, target, 'foo'), { 'SKILL.md': 'old' }, true);
    const results = [
      ...(await run(dir, [
        install('foo', { 'SKILL.md': 'claude only' }),
        remove('foo', '~/.codex/skills'),
      ])),
      ...(await run(dir, [install('foo', { 'SKILL.md': 'codex' }, '~/.codex/skills')])),
    ];
    expect(
      results.map((r) => r.status),
      target,
    ).toEqual(['completed', 'failed', 'failed']);
    expect(results[1]?.detail, target).toContain('skills.folder does not know this shape');
    expect(existsSync(join(dir, target, 'foo/SKILL.md')), target).toBe(true);
  }
});

// --- drift (ADR-0032) ---------------------------------------------------------------------------

test('skills.folder keeps the hash of the files, never the files, and a removal retires it', () => {
  const inputs = {
    state: 'present' as const,
    dir: '~/.claude/skills/foo',
    name: 'foo',
    files: { 'SKILL.md': b64('example-secret-value') },
  };
  const recorded = recordOf(skillsFolder, inputs, { kind: 'absent' });
  expect(recorded).toEqual({
    state: 'present',
    dir: '~/.claude/skills/foo',
    name: 'foo',
    sha256: expect.stringMatching(/^[0-9a-f]{64}$/),
  });
  expect(JSON.stringify(recorded)).not.toContain(b64('example-secret-value'));
  expect(
    keep(
      skillsFolder as Formula,
      { state: 'absent', dir: '~/.claude/skills/foo', name: 'foo' },
      {
        kind: 'absent',
      },
      '/home/user',
    ),
  ).toEqual({ kind: 'retire' });
});

test('skills.folder holds while the folder is as installed, and a hand edit or removal is drift', async () => {
  const dir = home();
  const files = { 'SKILL.md': b64('skill foo\n') };
  await run(dir, [
    operation(skillsFolder, { state: 'present', dir: '~/.claude/skills/foo', name: 'foo', files }),
  ]);
  const recorded = recordOf(
    skillsFolder,
    { state: 'present', dir: '~/.claude/skills/foo', name: 'foo', files },
    { kind: 'absent' },
  );
  const executor = scriptedExecutor(dir);
  expect((await recheckOf(skillsFolder, executor, recorded)).outcome).toBe('holds');
  writeFileSync(join(dir, '.claude/skills/foo/SKILL.md'), 'edited\n');
  expect((await recheckOf(skillsFolder, executor, recorded)).outcome).toBe('drifted');
  rmSync(join(dir, '.claude/skills/foo'), { recursive: true });
  expect((await recheckOf(skillsFolder, executor, recorded)).outcome).toBe('drifted');
});

test('readFolder leaves out everything under the marker name, whatever its type', async () => {
  const dir = home();
  const plain = join(dir, 'plain');
  const withFolder = join(dir, 'with-folder');
  const withLink = join(dir, 'with-link');
  for (const path of [plain, withFolder, withLink]) {
    mkdirSync(path);
    writeFileSync(join(path, 'SKILL.md'), 'skill\n');
  }
  mkdirSync(join(withFolder, SKILL_MARKER, 'deep'), { recursive: true });
  writeFileSync(join(withFolder, SKILL_MARKER, 'deep', 'x'), 'x\n');
  symlinkSync('nowhere', join(withLink, SKILL_MARKER));
  const executor = scriptedExecutor(dir);
  const keys = async (path: string) => [...(await readFolder(executor, path)).keys()];
  expect(await keys(plain)).toEqual(['SKILL.md']);
  expect(await keys(withFolder)).toEqual(['SKILL.md']);
  expect(await keys(withLink)).toEqual(['SKILL.md']);
});
