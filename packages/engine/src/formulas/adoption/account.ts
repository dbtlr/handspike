import { z } from 'zod';

import type { Executor, FileInfo, RunResult } from '../../executor/executor.js';
import { childPath, executorPath } from '../../executor/path.js';
import type { Formula, Probed } from '../../formula/formula.js';
import { accountName, mustRun, ownerOf, systemName, trustedFolder } from './shared.js';

// The folders above `path`, from `/` down to its parent: `/srv/hub` gives `/` and `/srv`.
function foldersAbove(path: string): string[] {
  const parts = path
    .split('/')
    .filter((part) => part !== '')
    .slice(0, -1);
  return ['/', ...parts.map((_, index) => `/${parts.slice(0, index + 1).join('/')}`)];
}

const accountInputs = z.strictObject({ account: accountName, system: systemName });

export type AccountInputs = z.infer<typeof accountInputs>;

/**
 * The account's place in macOS's Remote Login group: `absent` when the group does not exist, as on
 * Linux, where it is never asked.
 */
export type AccessGroup = 'absent' | 'member' | 'not-member';

/** The account: missing, or its home from the directory, with the home folder's mode and owner. */
export type AccountFound =
  | { exists: false; accessGroup: AccessGroup }
  | {
      exists: true;
      home: string;
      folder: { mode: number; owner: string } | null;
      accessGroup: AccessGroup;
    };

/** The group whose members macOS's Remote Login admits, when it exists. */
const accessGroupName = 'com.apple.access_ssh';

/** The first user ID a new macOS account may take: hidden accounts sit below 500. */
const firstMacUid = 401;

/** The home a new account is given: `/home/<account>` on Linux, `/Users/<account>` on macOS. */
const newHome = (inputs: AccountInputs): string =>
  childPath(inputs.system === 'linux' ? '/home' : '/Users', inputs.account);

/** Whether a failed `dscl` read says the record does not exist. */
const recordMissing = (result: RunResult): boolean =>
  `${result.stdout}\n${result.stderr}`.includes('eDSRecordNotFound');

/** What the directory says of the account's home: none, the path, or text it cannot read. */
type DirectoryHome =
  | { kind: 'missing' }
  | { kind: 'home'; home: string }
  | { kind: 'unknown'; output: string };

/**
 * The account's home from the directory: field six of `getent passwd` on Linux, and
 * `NFSHomeDirectory` from `dscl . -read` on macOS, which prints one value on the key's line, or a
 * value that holds a space on the next line, indented.
 */
async function directoryHome(executor: Executor, inputs: AccountInputs): Promise<DirectoryHome> {
  if (inputs.system === 'linux') {
    const result = await executor.run('getent', ['passwd', inputs.account]);
    if (result?.code === 2) {
      return { kind: 'missing' };
    }
    const fields = result?.code === 0 ? result.stdout.trim().split(':') : [];
    const home = fields.length === 7 ? fields[5] : undefined;
    return home?.startsWith('/') === true
      ? { kind: 'home', home }
      : {
          kind: 'unknown',
          output: result === undefined ? 'getent is not installed' : result.stdout,
        };
  }
  const args = ['.', '-read', `/Users/${inputs.account}`, 'NFSHomeDirectory'];
  const result = await executor.run('dscl', args);
  if (result !== undefined && result.code !== 0 && recordMissing(result)) {
    return { kind: 'missing' };
  }
  const text = result?.code === 0 ? result.stdout.replace(/\n$/, '') : '';
  const home = /^NFSHomeDirectory:(?: (\/\S*)|\n (\/.*))$/.exec(text);
  const path = home?.[1] ?? home?.[2];
  return path === undefined
    ? { kind: 'unknown', output: result === undefined ? 'dscl is not installed' : text }
    : { kind: 'home', home: path };
}

/** Where the account stands in macOS's Remote Login group; `absent` on Linux. */
async function accessGroup(
  executor: Executor,
  inputs: AccountInputs,
  exists: boolean,
): Promise<AccessGroup | { unknown: string }> {
  if (inputs.system === 'linux') {
    return 'absent';
  }
  const group = await executor.run('dscl', [
    '.',
    '-read',
    `/Groups/${accessGroupName}`,
    'RecordName',
  ]);
  if (group !== undefined && group.code !== 0 && recordMissing(group)) {
    return 'absent';
  }
  if (group?.code !== 0) {
    return { unknown: `dscl could not read the group ${accessGroupName}` };
  }
  if (!exists) {
    return 'not-member';
  }
  const checked = await mustRunAnyCode(executor, 'dseditgroup', [
    '-o',
    'checkmember',
    '-m',
    inputs.account,
    accessGroupName,
  ]);
  const answer = checked.stdout.trim();
  if (answer.startsWith('yes ')) {
    return 'member';
  }
  return answer.startsWith('no ')
    ? 'not-member'
    : { unknown: `dseditgroup -o checkmember answered: ${answer}` };
}

/** Runs a program whose exit code carries an answer; throws only when it cannot start. */
async function mustRunAnyCode(
  executor: Executor,
  program: string,
  args: readonly string[],
): Promise<RunResult> {
  const result = await executor.run(program, args);
  if (result === undefined) {
    throw new Error(`${program} is not installed`);
  }
  return result;
}

/** An unknown shape for a home that is a link, a file, or anything but a folder. */
function notAFolder(account: string, home: string, info: FileInfo): Probed<never> {
  return {
    known: false,
    reason: `${account}'s home ${home} is a ${info.type}, not a folder`,
    findings: { account, home, type: info.type, linkTarget: info.linkTarget },
  };
}

/** The lowest user ID from 401 up that no account in `dscl . -list /Users UniqueID` holds. */
async function freeMacUid(executor: Executor): Promise<number> {
  const listed = await mustRun(executor, 'dscl', ['.', '-list', '/Users', 'UniqueID']);
  const taken = new Set(
    listed.stdout
      .split('\n')
      .map((line) => line.trim().split(/\s+/).at(-1) ?? '')
      .filter((id) => /^-?\d+$/.test(id))
      .map(Number),
  );
  let uid = firstMacUid;
  while (taken.has(uid)) {
    uid += 1;
  }
  return uid;
}

/** Makes a missing account: `useradd` on Linux; a hidden `dscl` record on macOS. */
async function createAccount(executor: Executor, inputs: AccountInputs): Promise<void> {
  const { account } = inputs;
  if (inputs.system === 'linux') {
    await mustRun(executor, 'useradd', [
      '--create-home',
      '--home-dir',
      newHome(inputs),
      '--user-group',
      '--shell',
      '/bin/sh',
      account,
    ]);
    return;
  }
  const uid = await freeMacUid(executor);
  const record = `/Users/${account}`;
  await mustRun(executor, 'dscl', ['.', '-create', record]);
  const attributes: [string, string][] = [
    ['UniqueID', String(uid)],
    ['PrimaryGroupID', '20'],
    ['UserShell', '/bin/sh'],
    ['NFSHomeDirectory', newHome(inputs)],
    ['IsHidden', '1'],
    ['Password', '*'],
  ];
  for (const [key, value] of attributes) {
    await mustRun(executor, 'dscl', ['.', '-create', record, key, value]);
  }
}

/**
 * A local account Remote Login admits, with a home only it can enter (ADR-0033): the account
 * exists; its home is a folder it owns at mode 0700; and on macOS, when the group
 * `com.apple.access_ssh` exists, the account is a member, since Remote Login then admits only its
 * members. Carried out as root, so it reads the home from the directory, never from `~`.
 *
 * A home that is a link or anything but a folder is a shape it does not know, and so is one another
 * account owns, which it never takes over, one in a folder that is a link or that anyone but root
 * can write, and anything already at the new account's home
 * (`/home/<account>` on Linux, `/Users/<account>` on macOS) when the account does not exist. Apply
 * makes a missing account, with `useradd` and that home on Linux, and on macOS as a hidden `dscl`
 * record with shell `/bin/sh`, no password (`*`), primary group 20, that home, and the lowest free
 * user ID from 401 up. It then makes a missing home folder and gives it to the account, sets the
 * home's mode to 0700, and adds the account to the Remote Login group. It never changes an
 * existing account's other attributes.
 */
export const accessAccount: Formula<AccountInputs, AccountFound> = {
  name: 'access.account',
  version: 1,
  privilege: 'ssh-access',
  inputs: accountInputs,
  subject: (inputs) => inputs.account,
  describe: (inputs) => `make ${inputs.account} an account with a private home`,
  async probe(ctx, inputs) {
    const { account } = inputs;
    const directory = await directoryHome(ctx.executor, inputs);
    if (directory.kind === 'unknown') {
      return {
        known: false,
        reason: `the directory gives no home handspike can read for ${account}`,
        findings: { account, output: directory.output },
      };
    }
    if (directory.kind === 'missing') {
      const home = newHome(inputs);
      // The new home's folders must be root's alone too, before the account is made in them.
      for (const folder of foldersAbove(home)) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- each folder is checked in turn, from the top.
        const untrusted = await trustedFolder(ctx.executor, inputs.system, folder);
        if (untrusted !== undefined) {
          return untrusted;
        }
      }
      const there = await ctx.executor.stat(home);
      if (there !== null) {
        return {
          known: false,
          reason: `${account} does not exist, and a ${there.type} is already at ${home}`,
          findings: { account, home, type: there.type },
        };
      }
    }
    const exists = directory.kind === 'home';
    const group = await accessGroup(ctx.executor, inputs, exists);
    if (typeof group !== 'string') {
      return { known: false, reason: group.unknown, findings: { account } };
    }
    if (directory.kind === 'missing') {
      return { known: true, found: { exists: false, accessGroup: group } };
    }
    const { home } = directory;
    const info = await ctx.executor.stat(home);
    if (info !== null && info.type !== 'directory') {
      return notAFolder(account, home, info);
    }
    // A folder above the home that anyone but root can change could swap the home for another
    // after the probe, so every folder from `/` down to the home's parent must be root's alone.
    for (const folder of foldersAbove(executorPath(home))) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- each folder is checked in turn, from the top.
      const untrusted = await trustedFolder(ctx.executor, inputs.system, folder);
      if (untrusted !== undefined) {
        return untrusted;
      }
    }
    const folder =
      info === null
        ? null
        : { mode: info.mode & 0o777, owner: await ownerOf(ctx.executor, inputs.system, home) };
    if (folder !== null && folder.owner !== account) {
      return {
        known: false,
        reason: `${account}'s home ${home} is owned by ${folder.owner}, not ${account}`,
        findings: { account, home, owner: folder.owner },
      };
    }
    return { known: true, found: { exists: true, home, folder, accessGroup: group } };
  },
  check: (inputs, found) =>
    found.exists &&
    found.folder?.owner === inputs.account &&
    found.folder.mode === 0o700 &&
    found.accessGroup !== 'not-member',
  async apply(ctx, inputs, found) {
    const { account } = inputs;
    const done: string[] = [];
    if (!found.exists) {
      await createAccount(ctx.executor, inputs);
      done.push(`made the account ${account}`);
    }
    const directory = found.exists
      ? { kind: 'home' as const, home: found.home }
      : await directoryHome(ctx.executor, inputs);
    if (directory.kind !== 'home') {
      return { ok: false, detail: `${done.join('; ')}, and the directory gives it no home` };
    }
    const { home } = directory;
    const info = await ctx.executor.stat(home);
    if (info === null) {
      await mustRun(ctx.executor, 'mkdir', ['-m', '700', home]);
      await mustRun(ctx.executor, 'chown', [account, home]);
      done.push(`made ${home} for ${account}`);
    } else if (info.type !== 'directory') {
      return { ok: false, detail: `${account}'s home ${home} is a ${info.type}, not a folder` };
    }
    await mustRun(ctx.executor, 'chmod', ['700', home]);
    done.push(`made ${home} mode 0700`);
    if (found.accessGroup === 'not-member') {
      await mustRun(ctx.executor, 'dseditgroup', [
        '-o',
        'edit',
        '-a',
        account,
        '-t',
        'user',
        accessGroupName,
      ]);
      done.push(`added ${account} to ${accessGroupName}`);
    }
    return { ok: true, detail: done.join('; ') };
  },
};
