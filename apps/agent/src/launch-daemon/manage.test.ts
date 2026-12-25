import type { open } from 'node:fs/promises';
import { chmod, lstat, mkdir, readdir, readFile, stat, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { InvalidListenError } from '@handspike/service/listen.js';
import { makeScratchDirectory, scratchRoot } from '@handspike/testing/scratch.js';
import type { ProgramAnswer } from '@loomcli/testing';
import { beforeEach, describe, expect, test, vi } from 'vite-plus/test';

import { ListenNotLoopbackError } from '../serve-rules.js';
import { InstalledUnitUnreadableError, UnitListenPortError } from '../service.js';
import {
  controlDaemon,
  DaemonAccountMissingError,
  daemonDetails,
  DaemonLogFileError,
  DaemonLogFolderError,
  DaemonNeedsRootError,
  guiAgentLoaded,
  GuiAgentInstalledError,
  installDaemon,
  lookUpAccount,
  readDaemon,
  resolveDaemonValues,
  uninstallDaemon,
  UnitProgramError,
  UnitStateNotAbsoluteError,
  UnknownAccountError,
} from './manage.js';
import type { DaemonLayout, DaemonRun } from './manage.js';
import { mockHost } from './mock-host.js';
import { daemonPlist, daemonTemporaryPrefix } from './plist.js';
import type { DaemonValues } from './plist.js';
import { DaemonNotRunningError } from './stability.js';

// The paths whose handles were flushed with `sync`, in order, so a test can see a folder flushed.
const synced = vi.hoisted((): { paths: string[] } => ({ paths: [] }));
// A path whose file handle's `close` rejects, standing in for a close that fails.
const closeFails = vi.hoisted((): { path: string | undefined } => ({ path: undefined }));

vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<{ readonly open: typeof open }>();
  return {
    ...fs,
    open: async (...args: Parameters<typeof open>) => {
      const handle = await fs.open(...args);
      const sync = handle.sync.bind(handle);
      handle.sync = async () => {
        synced.paths.push(String(args[0]));
        await sync();
      };
      if (String(args[0]) === closeFails.path) {
        const close = handle.close.bind(handle);
        handle.close = async () => {
          await close();
          throw Object.assign(new Error('EIO: close failed'), { code: 'EIO' });
        };
      }
      return handle;
    },
  };
});

// The durable helpers flush the job file and its folder; record the folders they flush too. The
// scripted host says darwin on every platform, so the flushes run for the platform the test runs
// on: a full flush through macOS's libSystem cannot load on Linux.
vi.mock('@handspike/service/durable.js', async (importOriginal) => {
  const durable = await importOriginal<{
    readonly syncDescriptor: (fd: number, platform: NodeJS.Platform) => void;
    readonly syncFolder: (path: string, platform: NodeJS.Platform) => void;
  }>();
  return {
    ...durable,
    syncDescriptor: (fd: number) => {
      durable.syncDescriptor(fd, process.platform);
    },
    syncFolder: (path: string) => {
      synced.paths.push(path);
      durable.syncFolder(path, process.platform);
    },
  };
});

beforeEach(() => {
  synced.paths = [];
  closeFails.path = undefined;
});

const label = 'dev.handspike.agent';
// The account the daemon runs as is the test's own, so the install can give it the log file
// without root.
const accountIds = { gid: process.getgid?.() ?? 0, uid: process.getuid?.() ?? 0 };
const accountRecord = `RecordName: user\nNFSHomeDirectory: /Users/user\nPrimaryGroupID: ${String(accountIds.gid)}\nUniqueID: ${String(accountIds.uid)}\n`;
const dsclCall = 'dscl . -read /Users/user RecordName UniqueID PrimaryGroupID NFSHomeDirectory';

// A scratch layout standing in for /Library: its folders and owner are the test's own.
async function scratchLayout(): Promise<DaemonLayout> {
  const root = makeScratchDirectory('daemon');
  await mkdir(join(root, 'LaunchDaemons'));
  await mkdir(join(root, 'Logs'));
  const { gid, uid } = await stat(root);
  return {
    daemonsFolder: join(root, 'LaunchDaemons'),
    logFolder: join(root, 'Logs', 'handspike-agent'),
    owner: { gid, uid },
  };
}

const jobFile = (layout: DaemonLayout) => join(layout.daemonsFolder, `${label}.plist`);

/** What the fake launchd and directory answer, and how they change as calls arrive. */
type World = {
  /** Whether the job is loaded in the `system` domain. */
  loaded: boolean;
  /** Prints of the job after a bootout that still list it, before it is gone. */
  lingerPrints?: number;
  /** The prints still to list the job after the last bootout. */
  pending?: number;
  /** The exit of `launchctl print gui/<uid>/<label>`. */
  gui?: number;
  /** The dscl answer; `accountRecord` when omitted. */
  dscl?: ProgramAnswer;
  /** The dscl answers for other names, by name, before `dscl`. */
  others?: Readonly<Record<string, ProgramAnswer>>;
  /** What `launchctl print system/<label>` prints for a loaded job; `printed` when omitted. */
  printed?: string;
  /** What each later print of a loaded job says, in turn, before `printed`. */
  prints?: string[];
  /** The exit code of every bootstrap. */
  bootstrap?: number;
  /** The exit code of `launchctl print system/<label>` when it is neither 0 nor 113. */
  print?: number;
};

const printed = '\tstate = running\n\tpid = 42\n\tprogram = /usr/local/bin/handspike-agent\n';

function fakeSystem(world: World) {
  return (call: string): ProgramAnswer => {
    const [program, verb] = call.split(' ');
    if (program === 'dscl') {
      const name = /\/Users\/(\S+)/u.exec(call)?.[1] ?? '';
      return world.others?.[name] ?? world.dscl ?? { stdout: accountRecord };
    }
    if (verb === 'print' && call.includes('gui/')) {
      return { code: world.gui ?? 113 };
    }
    if (verb === 'print') {
      if (world.print !== undefined) {
        return { code: world.print };
      }
      if ((world.pending ?? 0) > 0) {
        world.pending = (world.pending ?? 0) - 1;
        return { stdout: world.printed ?? printed };
      }
      return world.loaded
        ? { stdout: world.prints?.shift() ?? world.printed ?? printed }
        : { code: 113 };
    }
    if (verb === 'bootout') {
      const answer = world.loaded ? {} : { code: 113 };
      world.loaded = false;
      world.pending = world.lingerPrints ?? 0;
      return answer;
    }
    if (verb === 'bootstrap') {
      const code = world.bootstrap ?? 0;
      world.loaded = code === 0;
      return { code };
    }
    return {};
  };
}

async function daemonRun(world: World, uid = 0, home = '/var/root') {
  const layout = await scratchLayout();
  const { calls, host, mock } = await mockHost(
    { env: { HOME: home, USER: uid === 0 ? 'root' : 'user' }, platform: 'darwin', uid },
    fakeSystem(world),
  );
  const run: DaemonRun = { host, layout, signal: new AbortController().signal };
  return { calls, layout, mock, run };
}

const request = {
  account: 'user',
  command: ['serve'],
  label,
  program: ['/usr/local/bin/handspike-agent'],
  unitListen: undefined,
  unitProgram: undefined,
  unitState: undefined,
} as const;

const userValues = (state = '/Users/user/.local/state/handspike-agent/state'): DaemonValues => ({
  account: 'user',
  environment: [
    ['HANDSPIKE_AGENT_LISTEN', '127.0.0.1:7421'],
    ['HANDSPIKE_AGENT_STATE', state],
    ['HOME', '/Users/user'],
    ['LOGNAME', 'user'],
    ['USER', 'user'],
  ],
  home: '/Users/user',
  label,
  words: ['/usr/local/bin/handspike-agent', 'serve'],
});

const installedJob = (account: string, state: string, listen: string) =>
  daemonPlist({
    account,
    environment: [
      ['HANDSPIKE_AGENT_LISTEN', listen],
      ['HANDSPIKE_AGENT_STATE', state],
    ],
    home: `/Users/${account}`,
    label,
    words: ['/usr/local/bin/handspike-agent', 'serve'],
  });

describe('lookUpAccount', () => {
  test('reads the account’s user ID, primary group, and home from its directory record', async () => {
    const { calls, run } = await daemonRun({
      dscl: {
        stdout:
          'RecordName: user\nNFSHomeDirectory: /Users/user\nPrimaryGroupID: 20\nUniqueID: 501\n',
      },
      loaded: false,
    });
    expect(await lookUpAccount(run, 'user')).toEqual({
      gid: 20,
      home: '/Users/user',
      name: 'user',
      uid: 501,
    });
    expect(calls).toEqual([dsclCall]);
  });

  test('reads a home whose path holds a space, which dscl writes on its own line', async () => {
    const { run } = await daemonRun({
      dscl: {
        stdout:
          'RecordName: user\nNFSHomeDirectory:\n /Users/some user\nPrimaryGroupID: 20\nUniqueID: 502\n',
      },
      loaded: false,
    });
    expect(await lookUpAccount(run, 'user')).toEqual({
      gid: 20,
      home: '/Users/some user',
      name: 'user',
      uid: 502,
    });
  });

  test.each([
    ['no record', { code: 56 }],
    [
      'no record name',
      { stdout: 'NFSHomeDirectory: /Users/user\nPrimaryGroupID: 20\nUniqueID: 501\n' },
    ],
    ['no home', { stdout: 'RecordName: user\nPrimaryGroupID: 20\nUniqueID: 501\n' }],
    [
      'a relative home',
      { stdout: 'RecordName: user\nNFSHomeDirectory: user\nPrimaryGroupID: 20\nUniqueID: 501\n' },
    ],
    [
      'two homes',
      { stdout: 'RecordName: user\nNFSHomeDirectory: /a /b\nPrimaryGroupID: 20\nUniqueID: 501\n' },
    ],
    [
      'no user ID',
      { stdout: 'RecordName: user\nNFSHomeDirectory: /Users/user\nPrimaryGroupID: 20\n' },
    ],
    [
      'a user ID that is not a number',
      {
        stdout:
          'RecordName: user\nNFSHomeDirectory: /Users/user\nPrimaryGroupID: 20\nUniqueID: x\n',
      },
    ],
    [
      'two user IDs',
      {
        stdout:
          'RecordName: user\nNFSHomeDirectory: /Users/user\nPrimaryGroupID: 20\nUniqueID: 501 502\n',
      },
    ],
    [
      'a user ID given on two lines',
      {
        stdout:
          'RecordName: user\nNFSHomeDirectory: /Users/user\nPrimaryGroupID: 20\nUniqueID: 501\nUniqueID: 0\n',
      },
    ],
    [
      'no primary group',
      { stdout: 'RecordName: user\nNFSHomeDirectory: /Users/user\nUniqueID: 501\n' },
    ],
    [
      'a primary group that is not a number',
      {
        stdout:
          'RecordName: user\nNFSHomeDirectory: /Users/user\nPrimaryGroupID: staff\nUniqueID: 501\n',
      },
    ],
    [
      'two primary groups',
      {
        stdout:
          'RecordName: user\nNFSHomeDirectory: /Users/user\nPrimaryGroupID: 20 80\nUniqueID: 501\n',
      },
    ],
    [
      'a primary group given on two lines',
      {
        stdout:
          'RecordName: user\nNFSHomeDirectory: /Users/user\nPrimaryGroupID: 20\nPrimaryGroupID: 0\nUniqueID: 501\n',
      },
    ],
  ])('refuses an account with %s', async (_name, dscl) => {
    const { run } = await daemonRun({ dscl, loaded: false });
    await expect(lookUpAccount(run, 'user')).rejects.toThrow(UnknownAccountError);
  });

  test('names the account by its record’s canonical name, the first, when asked by an alias', async () => {
    const { calls, run } = await daemonRun({
      dscl: {
        stdout:
          'RecordName: user alias\nNFSHomeDirectory: /Users/user\nPrimaryGroupID: 20\nUniqueID: 501\n',
      },
      loaded: false,
    });
    expect(await lookUpAccount(run, 'alias')).toEqual({
      gid: 20,
      home: '/Users/user',
      name: 'user',
      uid: 501,
    });
    expect(calls).toEqual([
      'dscl . -read /Users/alias RecordName UniqueID PrimaryGroupID NFSHomeDirectory',
    ]);
  });

  test('refuses root, user ID 0, which the daemon never runs as', async () => {
    const { run } = await daemonRun({
      dscl: {
        stdout: 'RecordName: root\nNFSHomeDirectory: /var/root\nPrimaryGroupID: 0\nUniqueID: 0\n',
      },
      loaded: false,
    });
    await expect(lookUpAccount(run, 'root')).rejects.toThrow(DaemonAccountMissingError);
  });

  test.each(['../root', 'a/b', '.hidden', '-dash'])(
    'refuses an account whose canonical record name is %j',
    async (canonical) => {
      const { run } = await daemonRun({
        dscl: {
          stdout: `RecordName: ${canonical}\nNFSHomeDirectory: /Users/user\nPrimaryGroupID: 20\nUniqueID: 501\n`,
        },
        loaded: false,
      });
      await expect(lookUpAccount(run, 'user')).rejects.toThrow(UnknownAccountError);
    },
  );

  test.each(['../root', 'a/b', '', '.hidden', 'user name'])(
    'refuses the name %j without asking the directory',
    async (name) => {
      const { calls, run } = await daemonRun({ loaded: false });
      await expect(lookUpAccount(run, name)).rejects.toThrow(UnknownAccountError);
      expect(calls).toEqual([]);
    },
  );
});

describe('guiAgentLoaded', () => {
  const account = { gid: 20, home: '/Users/user', name: 'user', uid: 501 };

  test.each([
    [0, true],
    [113, false],
    [112, false],
    [125, false],
  ])('reads launchctl print exit %i as loaded %s', async (gui, loaded) => {
    const { calls, run } = await daemonRun({ gui, loaded: false });
    expect(await guiAgentLoaded(run, account, label)).toBe(loaded);
    expect(calls).toEqual([`launchctl print gui/501/${label}`]);
  });

  test('throws for any other exit', async () => {
    const { run } = await daemonRun({ gui: 5, loaded: false });
    await expect(guiAgentLoaded(run, account, label)).rejects.toThrow(/launchctl print gui\/501/u);
  });
});

describe('resolveDaemonValues', () => {
  test('pins the account’s default state folder and the default address, both always', async () => {
    const { run } = await daemonRun({ loaded: false });
    expect(await resolveDaemonValues(run, request)).toEqual(userValues());
  });

  test('refuses a missing account before anything else', async () => {
    const { calls, run } = await daemonRun({ loaded: false });
    await expect(resolveDaemonValues(run, { ...request, account: undefined })).rejects.toThrow(
      DaemonAccountMissingError,
    );
    expect(calls).toEqual([]);
  });

  test.each([
    ['--unit-listen with port 0', { unitListen: '127.0.0.1:0' }, UnitListenPortError],
    ['a bad --unit-listen', { unitListen: 'nowhere' }, InvalidListenError],
    [
      'a --unit-listen that is not loopback',
      { unitListen: '0.0.0.0:7421' },
      ListenNotLoopbackError,
    ],
    ['a relative --unit-state', { unitState: 'state/agent' }, UnitStateNotAbsoluteError],
    ['a relative --unit-program', { unitProgram: 'bin/agent' }, UnitProgramError],
    [
      'a missing --unit-program',
      { unitProgram: join(scratchRoot, 'no-such-agent') },
      UnitProgramError,
    ],
    ['a folder as --unit-program', { unitProgram: scratchRoot }, UnitProgramError],
  ])('refuses %s before the job is touched', async (_name, flags, error) => {
    const { calls, layout, run } = await daemonRun({ loaded: true });
    const job = installedJob('user', '/srv/old', '127.0.0.1:7500');
    await writeFile(jobFile(layout), job);
    await expect(resolveDaemonValues(run, { ...request, ...flags })).rejects.toThrow(error);
    expect(calls.filter((call) => call.startsWith('launchctl'))).toEqual([]);
    expect(await readFile(jobFile(layout), 'utf8')).toBe(job);
  });

  test('runs --unit-program in place of the running program, with the command’s words', async () => {
    const { run } = await daemonRun({ loaded: false });
    const agent = join(makeScratchDirectory('agent-copy'), 'handspike-agent');
    await writeFile(agent, 'the account’s copy');
    const values = await resolveDaemonValues(run, {
      ...request,
      program: ['/usr/local/libexec/handspike/handspike-agent', 'extra'],
      unitProgram: agent,
    });
    expect(values.words).toEqual([agent, 'serve']);
  });

  test('names why a --unit-program is refused', async () => {
    const { run } = await daemonRun({ loaded: false });
    await expect(
      resolveDaemonValues(run, { ...request, unitProgram: 'bin/agent' }),
    ).rejects.toThrow('--unit-program must be an absolute path, and "bin/agent" is not.');
    const missing = join(scratchRoot, 'no-such-agent');
    await expect(resolveDaemonValues(run, { ...request, unitProgram: missing })).rejects.toThrow(
      `--unit-program must name an existing file, and nothing is at ${JSON.stringify(missing)}.`,
    );
    await expect(
      resolveDaemonValues(run, { ...request, unitProgram: scratchRoot }),
    ).rejects.toThrow(
      `--unit-program must name a file, and ${JSON.stringify(scratchRoot)} is not one.`,
    );
  });

  test('takes the flags first', async () => {
    const { layout, run } = await daemonRun({ loaded: false });
    await writeFile(jobFile(layout), installedJob('user', '/srv/old', '127.0.0.1:7500'));
    const values = await resolveDaemonValues(run, {
      ...request,
      unitListen: '127.0.0.2:7600',
      unitState: '/srv/new',
    });
    expect(Object.fromEntries(values.environment)).toMatchObject({
      HANDSPIKE_AGENT_LISTEN: '127.0.0.2:7600',
      HANDSPIKE_AGENT_STATE: '/srv/new',
    });
  });

  test('keeps the installed job’s state folder and address for the same account', async () => {
    const { layout, run } = await daemonRun({ loaded: false });
    await writeFile(jobFile(layout), installedJob('user', '/srv/old', '127.0.0.1:7500'));
    const values = await resolveDaemonValues(run, request);
    expect(Object.fromEntries(values.environment)).toMatchObject({
      HANDSPIKE_AGENT_LISTEN: '127.0.0.1:7500',
      HANDSPIKE_AGENT_STATE: '/srv/old',
    });
  });

  test('runs the job as the account’s canonical name when --account gives an alias', async () => {
    const { run } = await daemonRun({
      dscl: {
        stdout: `RecordName: user alias\n${accountRecord.replace('RecordName: user\n', '')}`,
      },
      loaded: false,
    });
    expect(await resolveDaemonValues(run, { ...request, account: 'alias' })).toEqual(userValues());
  });

  test('keeps the state folder of an installed job that names the same account by another spelling', async () => {
    const { layout, run } = await daemonRun({
      loaded: false,
      others: {
        alias: { stdout: accountRecord.replace('RecordName: user', 'RecordName: user alias') },
      },
    });
    await writeFile(jobFile(layout), installedJob('alias', '/srv/old', '127.0.0.1:7500'));
    const values = await resolveDaemonValues(run, request);
    expect(Object.fromEntries(values.environment)).toMatchObject({
      HANDSPIKE_AGENT_STATE: '/srv/old',
    });
  });

  test('never carries another account’s state folder to this one', async () => {
    const { layout, run } = await daemonRun({
      loaded: false,
      others: {
        other: {
          stdout: `RecordName: other\nNFSHomeDirectory: /Users/other\nPrimaryGroupID: 20\nUniqueID: ${String(accountIds.uid + 1)}\n`,
        },
      },
    });
    await writeFile(jobFile(layout), installedJob('other', '/Users/other/state', '127.0.0.1:7500'));
    const values = await resolveDaemonValues(run, request);
    expect(Object.fromEntries(values.environment)).toMatchObject({
      HANDSPIKE_AGENT_LISTEN: '127.0.0.1:7500',
      HANDSPIKE_AGENT_STATE: '/Users/user/.local/state/handspike-agent/state',
    });
  });

  test.each([
    ['not a property list', 'not a plist'],
    [
      'without UserName',
      installedJob('user', '/srv/old', '127.0.0.1:7500').replace(
        '<key>UserName</key>',
        '<key>Other</key>',
      ),
    ],
  ])('refuses an installed job that is %s, naming the file', async (_name, text) => {
    const { layout, run } = await daemonRun({ loaded: false });
    await writeFile(jobFile(layout), text);
    const refusal = resolveDaemonValues(run, request);
    await expect(refusal).rejects.toThrow(InstalledUnitUnreadableError);
    await expect(refusal).rejects.toThrow(jobFile(layout));
  });

  test('refuses an installed job that pins port 0', async () => {
    const { layout, run } = await daemonRun({ loaded: false });
    await writeFile(jobFile(layout), installedJob('user', '/srv/old', '127.0.0.1:0'));
    await expect(resolveDaemonValues(run, request)).rejects.toThrow(UnitListenPortError);
  });
});

// The calls on the `system` domain, leaving out the login-session agent's check.
const launchctlCalls = (calls: readonly string[]) =>
  calls.filter((call) => call.startsWith('launchctl') && !call.includes('gui/'));

describe('installDaemon', () => {
  test('refuses an account other than root, touching nothing', async () => {
    const { calls, layout, run } = await daemonRun({ loaded: false }, 501, '/Users/user');
    await expect(installDaemon(run, userValues())).rejects.toThrow(DaemonNeedsRootError);
    expect(calls).toEqual([]);
    expect(await readdir(layout.daemonsFolder)).toEqual([]);
  });

  test('refuses while the account’s login-session agent is loaded, touching nothing', async () => {
    const { calls, layout, run } = await daemonRun({ gui: 0, loaded: false });
    await expect(installDaemon(run, userValues())).rejects.toThrow(GuiAgentInstalledError);
    expect(calls).toEqual([dsclCall, `launchctl print gui/${String(accountIds.uid)}/${label}`]);
    expect(await readdir(layout.daemonsFolder)).toEqual([]);
  });

  test('writes the job at mode 0644, makes the log folder at 0755, and bootstraps the job', async () => {
    const { calls, layout, run } = await daemonRun({ loaded: false });
    await installDaemon(run, userValues());
    expect(await readFile(jobFile(layout), 'utf8')).toBe(daemonPlist(userValues()));
    const job = await stat(jobFile(layout));
    expect(job.mode & 0o777).toBe(0o644);
    expect({ gid: job.gid, uid: job.uid }).toEqual(layout.owner);
    const logs = await lstat(layout.logFolder);
    expect(logs.isDirectory()).toBe(true);
    expect(logs.mode & 0o777).toBe(0o755);
    expect({ gid: logs.gid, uid: logs.uid }).toEqual(layout.owner);
    expect(launchctlCalls(calls)).toEqual([
      `launchctl print system/${label}`,
      `launchctl enable system/${label}`,
      `launchctl bootstrap system ${jobFile(layout)}`,
      `launchctl print system/${label}`,
      `launchctl print system/${label}`,
    ]);
    expect(await readdir(layout.daemonsFolder)).toEqual([`${label}.plist`]);
  });

  test('gives the log folder 0755 and the job file 0644 under a umask of 077 too', async () => {
    const { layout, run } = await daemonRun({ loaded: false });
    const umask = process.umask(0o077);
    try {
      await installDaemon(run, userValues());
    } finally {
      process.umask(umask);
    }
    expect((await stat(layout.logFolder)).mode & 0o777).toBe(0o755);
    expect((await stat(jobFile(layout))).mode & 0o777).toBe(0o644);
  });

  test.each([
    ['loaded and unchanged', true, false],
    ['loaded and changed', true, true],
  ])('boots a job that is %s out, then bootstraps it again', async (_name, loaded, changed) => {
    const { calls, layout, run } = await daemonRun({ loaded });
    const before = changed ? userValues('/srv/old') : userValues();
    await writeFile(jobFile(layout), daemonPlist(before));
    await installDaemon(run, userValues());
    expect(await readFile(jobFile(layout), 'utf8')).toBe(daemonPlist(userValues()));
    expect(launchctlCalls(calls)).toEqual([
      `launchctl print system/${label}`,
      `launchctl bootout system/${label}`,
      `launchctl print system/${label}`,
      `launchctl enable system/${label}`,
      `launchctl bootstrap system ${jobFile(layout)}`,
      `launchctl print system/${label}`,
      `launchctl print system/${label}`,
    ]);
  });

  test.each([
    ['unchanged', false],
    ['changed', true],
  ])('bootstraps a job that is not loaded and %s, with no bootout', async (_name, changed) => {
    const { calls, layout, run } = await daemonRun({ loaded: false });
    const before = changed ? userValues('/srv/old') : userValues();
    await writeFile(jobFile(layout), daemonPlist(before));
    await installDaemon(run, userValues());
    expect(await readFile(jobFile(layout), 'utf8')).toBe(daemonPlist(userValues()));
    expect(launchctlCalls(calls)).toEqual([
      `launchctl print system/${label}`,
      `launchctl enable system/${label}`,
      `launchctl bootstrap system ${jobFile(layout)}`,
      `launchctl print system/${label}`,
      `launchctl print system/${label}`,
    ]);
  });

  test('does not rewrite a file that already holds the same text at its owner and mode', async () => {
    const { layout, run } = await daemonRun({ loaded: false });
    await writeFile(jobFile(layout), daemonPlist(userValues()));
    await chmod(jobFile(layout), 0o644);
    const before = await stat(jobFile(layout));
    await installDaemon(run, userValues());
    expect((await stat(jobFile(layout))).ino).toBe(before.ino);
  });

  test('rewrites a file that holds the same text at another mode, at mode 0644', async () => {
    const { layout, run } = await daemonRun({ loaded: false });
    await writeFile(jobFile(layout), daemonPlist(userValues()));
    await chmod(jobFile(layout), 0o664);
    const before = await stat(jobFile(layout));
    await installDaemon(run, userValues());
    const after = await stat(jobFile(layout));
    expect(after.ino).not.toBe(before.ino);
    expect(after.mode & 0o777).toBe(0o644);
    expect(await readFile(jobFile(layout), 'utf8')).toBe(daemonPlist(userValues()));
  });

  test.each([
    ['unchanged', true],
    ['changed', false],
  ])(
    'flushes the daemons folder when the job file is %s, so a retry never skips the flush',
    async (_name, unchanged) => {
      const { layout, run } = await daemonRun({ loaded: false });
      await writeFile(
        jobFile(layout),
        daemonPlist(unchanged ? userValues() : userValues('/srv/old')),
      );
      await chmod(jobFile(layout), 0o644);
      await installDaemon(run, userValues());
      expect(synced.paths).toContain(layout.daemonsFolder);
    },
  );

  test('waits until launchd no longer lists the job before it bootstraps it again', async () => {
    const { calls, layout, run } = await daemonRun({ lingerPrints: 1, loaded: true });
    await installDaemon(run, userValues());
    expect(launchctlCalls(calls)).toEqual([
      `launchctl print system/${label}`,
      `launchctl bootout system/${label}`,
      `launchctl print system/${label}`,
      `launchctl print system/${label}`,
      `launchctl enable system/${label}`,
      `launchctl bootstrap system ${jobFile(layout)}`,
      `launchctl print system/${label}`,
      `launchctl print system/${label}`,
    ]);
  });

  test('removes the temporary files an earlier install left, and only those', async () => {
    const { layout, run } = await daemonRun({ loaded: false });
    const leftover = `${daemonTemporaryPrefix(label)}0123abcd`;
    await writeFile(join(layout.daemonsFolder, leftover), 'partial');
    await writeFile(join(layout.daemonsFolder, 'com.example.other.plist'), 'other');
    await installDaemon(run, userValues());
    expect((await readdir(layout.daemonsFolder)).toSorted()).toEqual([
      'com.example.other.plist',
      `${label}.plist`,
    ]);
  });

  test('fails when launchctl refuses the bootstrap', async () => {
    const { run } = await daemonRun({ bootstrap: 5, loaded: false });
    await expect(installDaemon(run, userValues())).rejects.toThrow(/launchctl bootstrap system/u);
  });

  test.each([
    [
      'a link',
      async (layout: DaemonLayout) => {
        await mkdir(`${layout.logFolder}-real`);
        await symlink(`${layout.logFolder}-real`, layout.logFolder);
      },
      (layout) => layout,
    ],
    [
      'a file',
      async (layout: DaemonLayout) => {
        await writeFile(layout.logFolder, 'file');
      },
      (layout: DaemonLayout) => layout,
    ],
    [
      'writable by the group',
      async (layout: DaemonLayout) => {
        await mkdir(layout.logFolder);
        await chmod(layout.logFolder, 0o775);
      },
      (layout: DaemonLayout) => layout,
    ],
    [
      'owned by another account',
      async (layout: DaemonLayout) => {
        await mkdir(layout.logFolder, { mode: 0o755 });
      },
      (layout: DaemonLayout) => ({
        ...layout,
        owner: { ...layout.owner, uid: layout.owner.uid + 1 },
      }),
    ],
  ])(
    'refuses a log folder that is %s, before the job is touched',
    async (_name, plant, owner: (layout: DaemonLayout) => DaemonLayout) => {
      const world = { loaded: true };
      const { calls, layout, run } = await daemonRun(world);
      await plant(layout);
      await expect(installDaemon({ ...run, layout: owner(layout) }, userValues())).rejects.toThrow(
        DaemonLogFolderError,
      );
      expect(launchctlCalls(calls)).toEqual([]);
      expect(await readdir(layout.daemonsFolder)).toEqual([]);
      expect(world.loaded).toBe(true);
    },
  );
});

const logFile = (layout: DaemonLayout) => join(layout.logFolder, 'user.log');

describe('installDaemon’s log file', () => {
  test('makes the account’s log file itself, owned by the account and its primary group, mode 0600', async () => {
    const { layout, run } = await daemonRun({ loaded: false });
    await installDaemon(run, userValues());
    const file = await lstat(logFile(layout));
    expect(file.isFile()).toBe(true);
    expect(file.mode & 0o7777).toBe(0o600);
    expect({ gid: file.gid, uid: file.uid }).toEqual(accountIds);
  });

  test('names the log file by the account’s canonical name, not the alias the install was given', async () => {
    const { layout, run } = await daemonRun({
      dscl: { stdout: accountRecord.replace('RecordName: user', 'RecordName: user alias') },
      loaded: false,
    });
    await installDaemon(run, { ...userValues(), account: 'alias' });
    expect(await readdir(layout.logFolder)).toEqual(['user.log']);
  });

  test('keeps a log file the account already owns, as it is', async () => {
    const { layout, run } = await daemonRun({ loaded: false });
    await mkdir(layout.logFolder, { mode: 0o755 });
    await writeFile(logFile(layout), 'earlier output\n', { mode: 0o600 });
    const before = await lstat(logFile(layout));
    await installDaemon(run, userValues());
    expect((await lstat(logFile(layout))).ino).toBe(before.ino);
    expect(await readFile(logFile(layout), 'utf8')).toBe('earlier output\n');
  });

  test.each([
    [
      'a link',
      async (path: string) => {
        await writeFile(`${path}-target`, 'not the log', { mode: 0o644 });
        await symlink(`${path}-target`, path);
      },
    ],
    [
      'a link to nothing',
      async (path: string) => {
        await symlink(`${path}-missing`, path);
      },
    ],
    [
      'a folder',
      async (path: string) => {
        await mkdir(path);
      },
    ],
  ])('refuses a log file that is %s, before the job is touched', async (_name, plant) => {
    const world = { loaded: true };
    const { calls, layout, run } = await daemonRun(world);
    await mkdir(layout.logFolder, { mode: 0o755 });
    await plant(logFile(layout));
    const refusal = installDaemon(run, userValues());
    await expect(refusal).rejects.toThrow(DaemonLogFileError);
    await expect(refusal).rejects.toThrow(logFile(layout));
    expect(launchctlCalls(calls)).toEqual([]);
    expect(await readdir(layout.daemonsFolder)).toEqual([]);
    expect(world.loaded).toBe(true);
  });

  test('never writes through a link to a file elsewhere', async () => {
    const { layout, run } = await daemonRun({ loaded: false });
    await mkdir(layout.logFolder, { mode: 0o755 });
    const target = `${logFile(layout)}-target`;
    await writeFile(target, 'not the log', { mode: 0o644 });
    await symlink(target, logFile(layout));
    await expect(installDaemon(run, userValues())).rejects.toThrow(DaemonLogFileError);
    const kept = await lstat(target);
    expect(kept.mode & 0o7777).toBe(0o644);
    expect(await readFile(target, 'utf8')).toBe('not the log');
  });

  test('refuses a log file another account owns', async () => {
    const other = { gid: accountIds.gid, uid: accountIds.uid + 1 };
    const { calls, layout, run } = await daemonRun({
      dscl: {
        stdout: `RecordName: user\nNFSHomeDirectory: /Users/user\nPrimaryGroupID: ${String(other.gid)}\nUniqueID: ${String(other.uid)}\n`,
      },
      loaded: false,
    });
    await mkdir(layout.logFolder, { mode: 0o755 });
    await writeFile(logFile(layout), 'earlier output\n', { mode: 0o600 });
    await expect(installDaemon(run, userValues())).rejects.toThrow(DaemonLogFileError);
    expect(launchctlCalls(calls)).toEqual([]);
    expect(await readdir(layout.daemonsFolder)).toEqual([]);
    expect(await readFile(logFile(layout), 'utf8')).toBe('earlier output\n');
  });

  // Root may give a file to another account, so the chown this test relies on failing succeeds there.
  test.skipIf(accountIds.uid === 0)(
    'removes a log file it made when giving it to the account fails, keeping that error',
    async () => {
      // Giving a file to another account needs root, which the test is not, so the chown fails.
      const other = { gid: accountIds.gid, uid: accountIds.uid + 1 };
      const { calls, layout, run } = await daemonRun({
        dscl: {
          stdout: `RecordName: user\nNFSHomeDirectory: /Users/user\nPrimaryGroupID: ${String(other.gid)}\nUniqueID: ${String(other.uid)}\n`,
        },
        loaded: false,
      });
      await expect(installDaemon(run, userValues())).rejects.toThrow(/EPERM/u);
      expect(await readdir(layout.logFolder)).toEqual([]);
      expect(launchctlCalls(calls)).toEqual([]);
    },
  );

  test.skipIf(accountIds.uid === 0)(
    'removes that log file and keeps the setup error even when closing it fails too',
    async () => {
      const other = { gid: accountIds.gid, uid: accountIds.uid + 1 };
      const { layout, run } = await daemonRun({
        dscl: {
          stdout: `RecordName: user\nNFSHomeDirectory: /Users/user\nPrimaryGroupID: ${String(other.gid)}\nUniqueID: ${String(other.uid)}\n`,
        },
        loaded: false,
      });
      closeFails.path = join(layout.logFolder, 'user.log');
      await expect(installDaemon(run, userValues())).rejects.toThrow(/EPERM/u);
      expect(await readdir(layout.logFolder)).toEqual([]);
    },
  );
});

describe('uninstallDaemon', () => {
  test('refuses an account other than root', async () => {
    const { calls, run } = await daemonRun({ loaded: true }, 501, '/Users/user');
    await expect(uninstallDaemon(run, label)).rejects.toThrow(DaemonNeedsRootError);
    expect(calls).toEqual([]);
  });

  test.each([true, false])(
    'boots the job out, waits until it is gone, and removes its file (loaded %s)',
    async (loaded) => {
      const world = { loaded };
      const { calls, layout, run } = await daemonRun(world);
      await writeFile(jobFile(layout), daemonPlist(userValues()));
      await uninstallDaemon(run, label);
      expect(calls).toEqual([
        `launchctl bootout system/${label}`,
        `launchctl print system/${label}`,
      ]);
      expect(world.loaded).toBe(false);
      expect(await readdir(layout.daemonsFolder)).toEqual([]);
    },
  );

  test('fails, keeping the file, when launchctl cannot say whether the job is gone', async () => {
    const { layout, run } = await daemonRun({ loaded: true, print: 5 });
    await writeFile(jobFile(layout), daemonPlist(userValues()));
    await expect(uninstallDaemon(run, label)).rejects.toThrow(/launchctl print system/u);
    expect(await readdir(layout.daemonsFolder)).toEqual([`${label}.plist`]);
  });
});

describe('controlDaemon', () => {
  test.each(['start', 'stop', 'restart'] as const)(
    'refuses %s from an account other than root',
    async (verb) => {
      const { calls, run } = await daemonRun({ loaded: true }, 501, '/Users/user');
      await expect(controlDaemon(run, label, verb)).rejects.toThrow(DaemonNeedsRootError);
      expect(calls).toEqual([]);
    },
  );

  test('stop boots the job out, so KeepAlive cannot start it, and keeps its file', async () => {
    const world = { loaded: true };
    const { calls, layout, run } = await daemonRun(world);
    await writeFile(jobFile(layout), daemonPlist(userValues()));
    await controlDaemon(run, label, 'stop');
    expect(calls).toEqual([`launchctl bootout system/${label}`, `launchctl print system/${label}`]);
    expect(world.loaded).toBe(false);
    expect(await readdir(layout.daemonsFolder)).toEqual([`${label}.plist`]);
  });

  test.each([
    ['start', true, `launchctl kickstart system/${label}`],
    ['restart', true, `launchctl kickstart -k system/${label}`],
  ] as const)('%s kickstarts a loaded job', async (verb, loaded, call) => {
    const { calls, run } = await daemonRun({ loaded });
    await controlDaemon(run, label, verb);
    const print = `launchctl print system/${label}`;
    expect(calls).toEqual([print, call, print, print]);
  });

  test.each(['start', 'restart'] as const)(
    '%s bootstraps a job that is not loaded',
    async (verb) => {
      const { calls, layout, run } = await daemonRun({ loaded: false });
      await writeFile(jobFile(layout), daemonPlist(userValues()));
      await controlDaemon(run, label, verb);
      expect(calls).toEqual([
        `launchctl print system/${label}`,
        `launchctl enable system/${label}`,
        `launchctl bootstrap system ${jobFile(layout)}`,
        `launchctl print system/${label}`,
        `launchctl print system/${label}`,
      ]);
    },
  );
});

// What launchd prints of a job it started, of one that has yet to run, and of one that exits with 78
// each time it runs.
const runningAs = (pid: number, runs: number) =>
  `\tstate = running\n\tpid = ${String(pid)}\n\truns = ${String(runs)}\n`;
const neverRan = '\tstate = not running\n\truns = 0\n\tlast exit code = (never exited)\n';
const keepsExiting = '\tstate = spawn scheduled\n\truns = 2\n\tlast exit code = 78: EX_CONFIG\n';

describe('a started daemon', () => {
  const verbs = [
    ['install', async (run: DaemonRun) => installDaemon(run, userValues())],
    ['start', async (run: DaemonRun) => controlDaemon(run, label, 'start')],
    ['restart', async (run: DaemonRun) => controlDaemon(run, label, 'restart')],
  ] as const;

  test.each(verbs)(
    '%s succeeds when the same process runs three seconds later',
    async (_, start) => {
      const { layout, mock, run } = await daemonRun({
        loaded: false,
        prints: [runningAs(42, 1), runningAs(42, 1)],
      });
      await writeFile(jobFile(layout), daemonPlist(userValues()));
      await start(run);
      expect(mock.waited).toEqual([3000]);
    },
  );

  test.each(verbs)('%s fails when the daemon stops within three seconds', async (_, start) => {
    const { layout, run } = await daemonRun({
      loaded: false,
      prints: [runningAs(42, 1), keepsExiting],
    });
    await writeFile(jobFile(layout), daemonPlist(userValues()));
    const started = start(run);
    await expect(started).rejects.toThrow(DaemonNotRunningError);
    await expect(started).rejects.toThrow(/exited with 78/u);
    await expect(started).rejects.toThrow(`launchctl print system/${label}`);
  });

  test('install waits for a first run that launchd starts late, then three seconds more', async () => {
    const { mock, run } = await daemonRun({
      loaded: false,
      prints: [neverRan, neverRan, neverRan],
    });
    await installDaemon(run, userValues());
    expect(mock.waited).toEqual([250, 250, 250, 3000]);
  });

  test('install fails when a daemon that started late then stops', async () => {
    const { run } = await daemonRun({
      loaded: false,
      prints: [neverRan, runningAs(42, 1), keepsExiting],
    });
    await expect(installDaemon(run, userValues())).rejects.toThrow(/exited with 78/u);
  });

  test('install fails when launchd starts nothing within ten seconds', async () => {
    const { mock, run } = await daemonRun({ loaded: false, printed: neverRan });
    await expect(installDaemon(run, userValues())).rejects.toThrow(DaemonNotRunningError);
    expect(mock.waited.reduce((sum, each) => sum + each, 0)).toBe(10_000);
  });

  test.each([
    ['another process', runningAs(42, 1), runningAs(57, 2)],
    ['a first process that already ran twice', neverRan, runningAs(57, 2)],
  ])('install fails when it finds %s running three seconds later', async (_, first, last) => {
    const { run } = await daemonRun({ loaded: false, prints: [first, last] });
    await expect(installDaemon(run, userValues())).rejects.toThrow(/restarted during the check/u);
  });

  test('restart of a loaded job fails when launchd started nothing', async () => {
    const { run } = await daemonRun({ loaded: true, printed: neverRan });
    await expect(controlDaemon(run, label, 'restart')).rejects.toThrow(DaemonNotRunningError);
  });
});

describe('readDaemon', () => {
  test('reads a running job and the account it runs as, without root', async () => {
    const { calls, layout, run } = await daemonRun({ loaded: true }, 501, '/Users/user');
    await writeFile(jobFile(layout), daemonPlist(userValues()));
    expect(await readDaemon(run, label)).toEqual({
      account: 'user',
      installed: true,
      loaded: true,
      pid: 42,
      running: true,
      state: 'running',
    });
    expect(calls).toEqual([`launchctl print system/${label}`]);
  });

  test('reads an installed job that is not loaded, and one that is not installed', async () => {
    const installed = await daemonRun({ loaded: false }, 501, '/Users/user');
    await writeFile(jobFile(installed.layout), daemonPlist(userValues()));
    expect(await readDaemon(installed.run, label)).toEqual({
      account: 'user',
      installed: true,
      loaded: false,
      running: false,
      state: 'not loaded',
    });
    const absent = await daemonRun({ loaded: false }, 501, '/Users/user');
    expect(await readDaemon(absent.run, label)).toEqual({
      installed: false,
      loaded: false,
      running: false,
      state: 'not installed',
    });
  });

  test('reads the job’s own pid, the first, not one a later section prints', async () => {
    const { layout, run } = await daemonRun(
      { loaded: true, printed: '\tstate = running\n\tpid = 42\n\tpid = 7\n' },
      501,
      '/Users/user',
    );
    await writeFile(jobFile(layout), daemonPlist(userValues()));
    expect(await readDaemon(run, label)).toMatchObject({ pid: 42 });
  });

  test('reads the state as unknown when launchctl cannot say', async () => {
    const { layout, run } = await daemonRun({ loaded: true, print: 5 }, 501, '/Users/user');
    await writeFile(jobFile(layout), daemonPlist(userValues()));
    expect(await readDaemon(run, label)).toMatchObject({
      installed: true,
      running: false,
      state: 'unknown',
    });
  });
});

describe('daemonDetails', () => {
  const state = {
    account: 'user',
    installed: true,
    loaded: true,
    running: true,
    state: 'running',
  } as const;

  test('names the domain, the account, and the health asked at the job’s address', async () => {
    const { layout, run } = await daemonRun({ loaded: true }, 501, `${scratchRoot}/no-home`);
    await writeFile(jobFile(layout), installedJob('user', '/srv/agent', '127.0.0.1:1'));
    const details = await daemonDetails(run, state);
    expect(details.map(([name]) => name)).toEqual(['domain', 'account', 'health']);
    expect(details.slice(0, 2)).toEqual([
      ['domain', 'system'],
      ['account', 'user'],
    ]);
    expect(details[2]?.[1]).toMatch(/^no answer: /u);
  });

  test('run as the account, finds its login-session agent by the file in its own home', async () => {
    const home = makeScratchDirectory('home');
    await mkdir(join(home, 'Library', 'LaunchAgents'), { recursive: true });
    await writeFile(join(home, 'Library', 'LaunchAgents', `${label}.plist`), 'agent');
    const { calls, layout, run } = await daemonRun({ loaded: true }, 501, home);
    await writeFile(jobFile(layout), installedJob('user', '/srv/agent', '127.0.0.1:1'));
    const details = await daemonDetails(run, state);
    expect(new Map(details).get('conflict')).toContain('handspike-agent service uninstall');
    expect(calls).toEqual([]);
  });

  test('run as root, asks launchd for the login-session agent and reads nothing in the home', async () => {
    const home = makeScratchDirectory('home');
    await mkdir(join(home, 'Library', 'LaunchAgents'), { recursive: true });
    await writeFile(join(home, 'Library', 'LaunchAgents', `${label}.plist`), 'agent');
    const unloaded = await daemonRun({ gui: 113, loaded: true }, 0, home);
    await writeFile(jobFile(unloaded.layout), installedJob('user', '/srv/agent', '127.0.0.1:1'));
    const quiet = await daemonDetails(unloaded.run, state);
    expect(quiet.map(([name]) => name)).toEqual(['domain', 'account', 'health']);
    expect(unloaded.calls).toEqual([
      dsclCall,
      `launchctl print gui/${String(accountIds.uid)}/${label}`,
    ]);
    const loaded = await daemonRun({ gui: 0, loaded: true }, 0, home);
    await writeFile(jobFile(loaded.layout), installedJob('user', '/srv/agent', '127.0.0.1:1'));
    const details = await daemonDetails(loaded.run, state);
    expect(new Map(details).get('conflict')).toContain('as user');
  });
});
