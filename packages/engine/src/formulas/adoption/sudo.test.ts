import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { describe, expect, test } from 'vite-plus/test';

import type { RunResult } from '../../executor/executor.js';
import { operation } from '../../formula/formula.js';
import { fails, ok, rootedExecutor, runWith } from './fixtures.js';
import type { SystemName } from './shared.js';
import { accessSudo } from './sudo.js';

const rule = 'handspike ALL=(ALL:ALL) NOPASSWD: ALL\n';

const layouts = {
  linux: { etc: '/etc', include: '@includedir /etc/sudoers.d' },
  macos: { etc: '/private/etc', include: '#includedir /private/etc/sudoers.d' },
} as const;

type Machine = {
  system?: SystemName;
  /** `/etc/sudoers`' text, or null for none. */
  sudoers?: string | null;
  /** What `visudo -c -f` answers. */
  visudo?: (file: string) => RunResult | undefined;
  owner?: string;
  /** The sudoers folder's owner, as `stat` names it. */
  folderOwner?: string;
};

function fixture({
  folderOwner = 'root',
  owner = 'root',
  sudoers,
  system = 'linux',
  visudo = () => ok(),
}: Machine = {}) {
  const root = makeScratchDirectory('sudo');
  const { etc, include } = layouts[system];
  const folder = join(root, etc, 'sudoers.d');
  mkdirSync(folder, { recursive: true });
  const text = sudoers === undefined ? `root ALL=(ALL:ALL) ALL\n${include}\n` : sudoers;
  if (text !== null) {
    writeFileSync(join(root, etc, 'sudoers'), text);
  }
  // A file root writes is root's: once visudo has checked the staged rule, `stat` names root.
  const owners = { current: owner };
  const executor = rootedExecutor(root, {
    stat: (args) => ok(`${args.at(-1) === `${etc}/sudoers.d` ? folderOwner : owners.current}\n`),
    ls: (args) => ok(`drwxr-xr-x  2 root  wheel  64 Jan  1 00:00 ${args.at(-1) ?? ''}\n`),
    visudo: (args) => {
      const answer = visudo(executor.onDisk(args.at(-1) ?? ''));
      owners.current = 'root';
      return answer;
    },
  });
  const op = operation(accessSudo, { account: 'handspike', system });
  const run = () => runWith(executor, [op], join(root, 'backups'));
  return { executor, file: join(folder, 'handspike'), folder, op, root, run };
}

test('access.sudo is SSH access, named for the account', () => {
  const { op } = fixture();
  expect(op.id).toBe('access.sudo:handspike');
  expect([accessSudo.privilege, accessSudo.version]).toEqual(['ssh-access', 1]);
  expect(() => operation(accessSudo, { account: 'Hub', system: 'linux' })).toThrow();
  expect(() => operation(accessSudo, { account: 'hub.x', system: 'linux' })).toThrow();
  expect(() => operation(accessSudo, { account: 'hub', system: 'windows' })).toThrow();
});

describe.each(['linux', 'macos'] as const)('on %s', (system) => {
  test('a missing rule is staged, checked with visudo, and moved into place at mode 0440', async () => {
    const checked: string[] = [];
    const { executor, file, folder, run } = fixture({
      system,
      visudo: (staged) => {
        checked.push(readFileSync(staged, 'utf8'));
        expect(statSync(staged).mode & 0o777).toBe(0o440);
        return ok();
      },
    });
    expect(await run()).toEqual([expect.objectContaining({ status: 'completed' })]);
    expect(readFileSync(file, 'utf8')).toBe(rule);
    expect(statSync(file).mode & 0o777).toBe(0o440);
    expect(checked).toEqual([rule]);
    expect(readdirSync(folder)).toEqual(['handspike']);
    const staging = `${layouts[system].etc}/sudoers.d/handspike.handspike-new`;
    expect(executor.calls).toContainEqual(['visudo', '-c', '-f', staging]);
  });

  test('a rule visudo rejects is never put in place, and the staging file is removed', async () => {
    const { file, folder, run } = fixture({
      system,
      visudo: () => fails(1, 'handspike.handspike-new:1:20: syntax error'),
    });
    const [result] = await run();
    expect(result?.status).toBe('failed');
    expect(result?.detail).toContain('syntax error');
    expect(existsSync(file)).toBe(false);
    expect(readdirSync(folder)).toEqual([]);
  });
});

test('the rule as desired, owned by root at 0440, holds', async () => {
  const { executor, file, run } = fixture();
  writeFileSync(file, rule, { mode: 0o440 });
  expect((await run())[0]).toMatchObject({ status: 'completed', detail: 'already holds' });
  expect(executor.calls.map(([program]) => program)).toEqual(['stat', 'stat']);
});

test('another rule, mode, or owner is replaced, backing the old rule up', async () => {
  const other = fixture();
  writeFileSync(other.file, 'handspike ALL=(ALL) ALL\n', { mode: 0o440 });
  const [result] = await other.run();
  expect(result?.status).toBe('completed');
  expect(readFileSync(other.file, 'utf8')).toBe(rule);
  expect(result?.detail).toContain('backup in');

  const loose = fixture();
  writeFileSync(loose.file, rule, { mode: 0o644 });
  expect((await loose.run())[0]?.status).toBe('completed');
  expect(statSync(loose.file).mode & 0o777).toBe(0o440);

  const owned = fixture({ owner: 'handspike' });
  writeFileSync(owned.file, rule, { mode: 0o440 });
  expect((await owned.run())[0]?.status).toBe('completed');
  expect(owned.executor.calls.map(([program]) => program)).toContain('visudo');
});

test('a sudoers without an includedir for the folder is an unknown shape, and nothing is written', async () => {
  for (const sudoers of [
    'root ALL=(ALL:ALL) ALL\n',
    'root ALL=(ALL:ALL) ALL\n@includedir /etc/other.d\n',
    null,
  ]) {
    const { executor, folder, run } = fixture({ sudoers });
    const [result] = await run();
    expect(result?.status).toBe('failed');
    expect(result?.detail).toContain('does not know this shape');
    expect(readdirSync(folder)).toEqual([]);
    expect(executor.calls).toEqual([]);
  }
});

test('a folder or a link at the rule’s path is an unknown shape', async () => {
  const { file, run } = fixture();
  mkdirSync(file);
  const [result] = await run();
  expect(result?.status).toBe('failed');
  expect(result?.detail).toContain('directory');
});

test('a sudoers folder that is a link, not a folder, group- or other-writable, or not root’s is an unknown shape, before any write', async () => {
  const cases: [string, (folder: string, root: string) => void, string][] = [
    [
      'a link',
      (folder, root) => {
        rmSync(folder, { recursive: true });
        mkdirSync(join(root, 'elsewhere'));
        symlinkSync(join(root, 'elsewhere'), folder);
      },
      'root',
    ],
    [
      'a file',
      (folder) => {
        rmSync(folder, { recursive: true });
        writeFileSync(folder, '');
      },
      'root',
    ],
    ['group-writable', (folder) => chmodSync(folder, 0o775), 'root'],
    ['other-writable', (folder) => chmodSync(folder, 0o757), 'root'],
    ['not root’s', () => {}, 'handspike'],
  ];
  for (const [name, arrange, folderOwner] of cases) {
    const { executor, root, run } = fixture({ folderOwner });
    arrange(join(root, 'etc/sudoers.d'), root);
    // oxlint-disable-next-line eslint/no-await-in-loop -- each case is its own machine.
    const [result] = await run();
    expect(result?.status, name).toBe('failed');
    expect(result?.detail, name).toContain('does not know this shape');
    expect(existsSync(join(root, 'etc/sudoers.d/handspike')), name).toBe(false);
    expect(existsSync(join(root, 'elsewhere/handspike')), name).toBe(false);
    expect(
      executor.calls.map(([program]) => program),
      name,
    ).not.toContain('visudo');
  }
});
