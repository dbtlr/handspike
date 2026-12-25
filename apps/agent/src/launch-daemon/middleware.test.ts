import type { existsSync, lstatSync, openSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import type { access, lstat, open } from 'node:fs/promises';
import { join } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { Application, EX_CONFIG, EX_NOPERM, EX_USAGE } from '@loomcli/core';
import { service } from '@loomcli/plugins/service';
import { mockProcess } from '@loomcli/testing';
import type { ProgramAnswer, ProgramCall } from '@loomcli/testing';
import { describe, expect, test, vi } from 'vite-plus/test';

import { serveCommand } from '../commands/serve.js';
import { agentService, installedUnitVariables } from '../service.js';
import type { DaemonLayout } from './manage.js';
import { daemonPlist } from './plist.js';
import { launchDaemon } from './plugin.js';

// Every path the run reads or opens, so a test can check that root touches nothing under a home.
const touched = vi.hoisted(() => {
  const paths: string[] = [];
  const record =
    <A extends unknown[], R>(call: (...args: A) => R) =>
    (...args: A): R => {
      paths.push(String(args[0]));
      return call(...args);
    };
  return { paths, record };
});

// The scripted host says darwin on every platform, so the install's flushes run for the platform
// the test runs on: a full flush through macOS's libSystem cannot load on Linux.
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
      durable.syncFolder(path, process.platform);
    },
  };
});

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<{
    readonly existsSync: typeof existsSync;
    readonly lstatSync: typeof lstatSync;
    readonly openSync: typeof openSync;
    readonly readdirSync: typeof readdirSync;
    readonly readFileSync: typeof readFileSync;
    readonly statSync: typeof statSync;
  }>();
  const { record } = touched;
  return {
    ...fs,
    existsSync: record(fs.existsSync),
    lstatSync: record(fs.lstatSync),
    openSync: record(fs.openSync),
    readFileSync: record(fs.readFileSync),
    readdirSync: record(fs.readdirSync),
    statSync: record(fs.statSync),
  };
});

vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<{
    readonly access: typeof access;
    readonly lstat: typeof lstat;
    readonly open: typeof open;
    readonly readdir: typeof readdir;
    readonly readFile: typeof readFile;
    readonly stat: typeof stat;
  }>();
  const { record } = touched;
  return {
    ...fs,
    access: record(fs.access),
    lstat: record(fs.lstat),
    open: record(fs.open),
    readFile: record(fs.readFile),
    readdir: record(fs.readdir),
    stat: record(fs.stat),
  };
});

const underHome = (home: string): string[] =>
  touched.paths.filter((path) => path === home || path.startsWith(`${home}/`));

const label = 'dev.handspike.agent';
const binary = '/usr/local/bin/handspike-agent';
// The account the daemon runs as is the test's own, so the install can give it the log file
// without root.
const accountIds = { gid: process.getgid?.() ?? 0, uid: process.getuid?.() ?? 0 };
const guiTarget = `gui/${String(accountIds.uid)}/${label}`;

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

// The exit code Loom gives a run whose input it cannot parse or validate.
const inputFault = 2;

const jobFile = (layout: DaemonLayout) => join(layout.daemonsFolder, `${label}.plist`);

/** The Agent's service wiring, as `application.ts` installs it, with the daemon's files in `layout`. */
const agentWith = (layout: DaemonLayout) =>
  new Application('handspike-agent', {
    description: 'Run the handspike Agent, which acts on this Node for the Hub.',
    plugins: [service(agentService), launchDaemon({ layout })],
    version: '0.5.2',
  }).command(serveCommand);

type Answer = (call: string) => ProgramAnswer;

/** launchd, the directory, systemd, and logind as a test states them; every call is recorded. */
type World = {
  /** Whether the daemon's job is loaded. */
  loaded?: boolean;
  /** What each print of the loaded daemon says, in turn, before `printed`. */
  prints?: string[];
  /** What the loaded daemon's other prints say, in place of running as pid 42. */
  printed?: string;
  /** Whether the login-session agent's job is loaded in `gui/<uid>`. */
  guiLoaded?: boolean;
  /** Whether systemd runs the user unit. */
  unitRunning?: boolean;
  /** What loginctl answers. */
  loginctl?: Answer;
  /**
   * Whether the account has a desktop session, so a `gui/<uid>` domain; with false, every call
   * on that domain answers 125, as macOS 15 does.
   */
  session?: boolean;
  /** Whether `launchctl bootstrap gui/<uid>` fails, with 5, an input/output error. */
  bootstrapFails?: boolean;
};

function programs(world: World, calls: string[]) {
  const record =
    (answer: Answer) =>
    ({ args, command }: ProgramCall): ProgramAnswer => {
      const call = [command, ...args].join(' ');
      calls.push(call);
      return answer(call);
    };
  return {
    dscl: record(() => ({
      stdout: `RecordName: user\nNFSHomeDirectory: /Users/user\nPrimaryGroupID: ${String(accountIds.gid)}\nUniqueID: ${String(accountIds.uid)}\n`,
    })),
    launchctl: record((call) => {
      if (world.session === false && / gui\//u.test(call)) {
        return { code: 125, stderr: 'Domain does not support specified action\n' };
      }
      if (world.bootstrapFails === true && call.startsWith('launchctl bootstrap gui/')) {
        return { code: 5, stderr: 'Bootstrap failed: 5: Input/output error\n' };
      }
      if (/^launchctl print gui\/\d+$/u.test(call)) {
        return {};
      }
      // Loom's install reads a started job twice and succeeds only on a running one. The run's
      // uid need not be the machine's, so the job matches in any gui domain.
      if (/^launchctl print gui\/\d+\//u.test(call) && call.endsWith(`/${label}`)) {
        return world.guiLoaded === true
          ? { stdout: '\tstate = running\n\tpid = 43\n' }
          : { code: 113 };
      }
      if (call === `launchctl print system/${label}`) {
        return world.loaded === true
          ? { stdout: world.prints?.shift() ?? world.printed ?? '\tstate = running\n\tpid = 42\n' }
          : { code: 113 };
      }
      if (call.startsWith('launchctl bootout system/')) {
        world.loaded = false;
      }
      if (call.startsWith('launchctl bootstrap system ')) {
        world.loaded = true;
      }
      if (call.startsWith('launchctl bootout gui/')) {
        world.guiLoaded = false;
      }
      if (call.startsWith('launchctl bootstrap gui/')) {
        world.guiLoaded = true;
      }
      return call.startsWith('launchctl print gui/') ? { code: 113 } : {};
    }),
    loginctl: record(world.loginctl ?? (() => ({ stdout: 'Linger=yes\n' }))),
    systemctl: record((call) => {
      if (/^systemctl --user (?:re)?start /u.test(call)) {
        world.unitRunning = true;
      }
      if (/^systemctl --user (?:stop|disable --now) /u.test(call)) {
        world.unitRunning = false;
      }
      if (call.startsWith('systemctl --user show ') && world.unitRunning === true) {
        return {
          stdout:
            'ActiveState=active\nSubState=running\nMainPID=44\nNRestarts=0\nResult=success\nExecMainCode=0\nExecMainStatus=0\n',
        };
      }
      return {};
    }),
  };
}

// logind for an account that is logged in, as `loginctl` answers for it: it takes each `--property`
// as one name, so it prints nothing for `State,Linger`.
const logind =
  (linger: 'no' | 'yes', enables = true): Answer =>
  (call) => {
    if (!call.includes('show-user')) {
      return enables ? {} : { code: 1 };
    }
    const asked = new Set(
      [...call.matchAll(/--property=(?<name>\S+)/gu)].map((each) => each.groups?.name),
    );
    const properties = { Linger: linger, State: 'active' };
    const shown = Object.entries(properties).filter(([name]) => asked.has(name));
    return { stdout: shown.map(([name, value]) => `${name}=${value}\n`).join('') };
  };

type Run = {
  readonly argv: readonly string[];
  readonly platform: 'darwin' | 'linux';
  readonly uid: number;
  readonly home: string;
  readonly layout: DaemonLayout;
  readonly world?: World;
  readonly env?: Readonly<Record<string, string>>;
  readonly build?: 'development' | 'distributed';
};

async function runAgent({
  argv,
  build = 'distributed',
  env = {},
  home,
  layout,
  platform,
  uid,
  world = {},
}: Run) {
  const calls: string[] = [];
  const mock = mockProcess({
    argv: [...argv],
    env: { HOME: home, USER: uid === 0 ? 'root' : 'user', ...env },
    platform,
    program: [binary],
    programs: programs(world, calls),
    release: { build },
    uid,
  });
  touched.paths.length = 0;
  const code = await agentWith(layout).run({ process: mock });
  return {
    calls,
    code,
    stderr: mock.stderr.text,
    stdout: mock.stdout.text,
    waited: mock.waited,
  };
}

const installedJob = (account: string) =>
  daemonPlist({
    account,
    environment: [
      ['HANDSPIKE_AGENT_LISTEN', '127.0.0.1:1'],
      ['HANDSPIKE_AGENT_STATE', `/Users/${account}/.local/state/handspike-agent`],
      ['HOME', `/Users/${account}`],
    ],
    home: `/Users/${account}`,
    label,
    words: [binary, 'serve'],
  });

const guiAgentFile = (home: string) => join(home, 'Library', 'LaunchAgents', `${label}.plist`);

// What launchd prints of a daemon that exits with 78 each time it runs.
const exited = '\tstate = spawn scheduled\n\truns = 2\n\tlast exit code = 78: EX_CONFIG\n';
// Runs `service status --check` as the account, with the daemon installed.
const checkDaemon = async (world: World) => {
  const layout = await scratchLayout();
  await writeFile(jobFile(layout), installedJob('user'));
  return runAgent({
    argv: ['service', 'status', '--check'],
    home: makeScratchDirectory('home'),
    layout,
    platform: 'darwin',
    uid: 501,
    world,
  });
};

describe('on macOS', () => {
  test('status reports the installed daemon as Loom’s status would, asking nothing as root', async () => {
    const layout = await scratchLayout();
    await writeFile(jobFile(layout), installedJob('user'));
    const home = makeScratchDirectory('home');
    const { calls, code, stdout } = await runAgent({
      argv: ['service', 'status'],
      home,
      layout,
      platform: 'darwin',
      uid: 501,
      world: { loaded: true },
    });
    expect(code).toBe(0);
    const lines = stdout.trimEnd().split('\n');
    expect(lines[0]).toBe(`${label}: running (pid 42)`);
    expect(lines.slice(1, 5)).toEqual([
      `  unit     ${jobFile(layout)}`,
      `  output   ${join(layout.logFolder, 'user.log')} (file missing)`,
      '  domain   system',
      '  account  user',
    ]);
    expect(lines[5]).toMatch(/^ {2}health {3}no answer: /u);
    expect(calls).toEqual([`launchctl print system/${label}`]);
  });

  test('status --check succeeds for a daemon that still runs three seconds later', async () => {
    const { code, stdout, waited } = await checkDaemon({ loaded: true });
    expect(code).toBe(0);
    expect(stdout).toContain(`${label}: running (pid 42)`);
    expect(waited).toEqual([3000]);
  });

  test.each([
    ['is not loaded', { loaded: false }, 'not loaded', 'Run sudo handspike-agent service start'],
    ['keeps exiting', { loaded: true, printed: exited }, 'spawn scheduled', 'exited with 78'],
    [
      'stops during the check',
      { loaded: true, printed: exited, prints: ['\tstate = running\n\tpid = 42\n'] },
      'spawn scheduled',
      'exited with 78',
    ],
  ])('status --check reports a daemon that %s, then exits 1', async (_, world, state, reason) => {
    const { code, stderr, stdout } = await checkDaemon(world);
    expect(code).toBe(1);
    expect(stdout).toContain(`${label}: ${state}`);
    expect(stderr).toContain(reason);
  });

  test('status without --check exits 0 for a daemon that is not loaded', async () => {
    const layout = await scratchLayout();
    await writeFile(jobFile(layout), installedJob('user'));
    const { code, stdout, waited } = await runAgent({
      argv: ['service', 'status'],
      home: makeScratchDirectory('home'),
      layout,
      platform: 'darwin',
      uid: 501,
      world: { loaded: false },
    });
    expect(code).toBe(0);
    expect(stdout).toContain(`${label}: not loaded`);
    expect(waited).toEqual([]);
  });

  test('install as root fails, saying why, when the daemon keeps exiting', async () => {
    const { code, stderr } = await runAgent({
      argv: ['service', 'install', '--account', 'user'],
      home: '/var/root',
      layout: await scratchLayout(),
      platform: 'darwin',
      uid: 0,
      world: { loaded: false, printed: exited },
    });
    expect(code).toBe(1);
    expect(stderr).toContain('exited with 78');
    expect(stderr).not.toContain('Started');
  });

  test('install as root writes and starts the daemon, never reading the account’s home', async () => {
    const layout = await scratchLayout();
    const home = makeScratchDirectory('home');
    await mkdir(join(home, 'Library', 'LaunchAgents'), { recursive: true });
    await writeFile(guiAgentFile(home), 'a login-session agent root must not read');
    const world: World = { loaded: false };
    const { calls, code, stderr } = await runAgent({
      argv: ['service', 'install', '--account', 'user', '--unit-listen', '127.0.0.1:7500'],
      home,
      layout,
      platform: 'darwin',
      uid: 0,
      world,
    });
    expect({ code, stderr }).toMatchObject({ code: 0 });
    expect(stderr).toContain(`Started ${label} as a LaunchDaemon that runs as user.`);
    const variables = installedUnitVariables(await readFile(jobFile(layout), 'utf8'), 'launchd');
    expect(variables).toEqual({
      HANDSPIKE_AGENT_LISTEN: '127.0.0.1:7500',
      HANDSPIKE_AGENT_STATE: '/Users/user/.local/state/handspike-agent/state',
    });
    expect(await readFile(jobFile(layout), 'utf8')).toContain(
      `<string>${binary}</string>\n    <string>serve</string>`,
    );
    expect(calls).toEqual([
      'dscl . -read /Users/user RecordName UniqueID PrimaryGroupID NFSHomeDirectory',
      'dscl . -read /Users/user RecordName UniqueID PrimaryGroupID NFSHomeDirectory',
      `launchctl print ${guiTarget}`,
      `launchctl print system/${label}`,
      `launchctl enable system/${label}`,
      `launchctl bootstrap system ${jobFile(layout)}`,
      `launchctl print system/${label}`,
      `launchctl print system/${label}`,
    ]);
    expect(world.loaded).toBe(true);
    expect(underHome(home)).toEqual([]);
    // Neither does root touch the managed account's own home, which the dscl record names.
    expect(underHome('/Users/user')).toEqual([]);
  });

  test('install as root with --unit-program names that program in the daemon, not the running one', async () => {
    const layout = await scratchLayout();
    const agent = join(makeScratchDirectory('agent-copy'), 'handspike-agent');
    await writeFile(agent, 'the account’s copy');
    const { code, stderr } = await runAgent({
      argv: ['service', 'install', '--account', 'user', '--unit-program', agent],
      home: '/var/root',
      layout,
      platform: 'darwin',
      uid: 0,
      world: { loaded: false },
    });
    expect({ code, stderr }).toMatchObject({ code: 0 });
    const job = await readFile(jobFile(layout), 'utf8');
    expect(job).toContain(`<string>${agent}</string>\n    <string>serve</string>`);
    expect(job).not.toContain(binary);
  });

  test('install as root with a --unit-program that is not a file is refused before anything is touched', async () => {
    const layout = await scratchLayout();
    const missing = join(makeScratchDirectory('agent-copy'), 'handspike-agent');
    const { calls, code, stderr } = await runAgent({
      argv: ['service', 'install', '--account', 'user', '--unit-program', missing],
      home: '/var/root',
      layout,
      platform: 'darwin',
      uid: 0,
    });
    expect(code).toBe(EX_USAGE);
    expect(stderr).toContain('--unit-program must name an existing file');
    expect(calls.filter((call) => call.startsWith('launchctl'))).toEqual([]);
    expect(await readdir(layout.daemonsFolder)).toEqual([]);
  });

  test('install as root without --account is refused before anything is touched', async () => {
    const layout = await scratchLayout();
    const { calls, code, stderr } = await runAgent({
      argv: ['service', 'install'],
      home: '/var/root',
      layout,
      platform: 'darwin',
      uid: 0,
    });
    expect(code).toBe(EX_USAGE);
    expect(stderr).toContain('--account');
    expect(calls).toEqual([]);
    expect(await readdir(layout.daemonsFolder)).toEqual([]);
  });

  test.each(['install', 'stop'] as const)('%s on the daemon needs root', async (child) => {
    const layout = await scratchLayout();
    await writeFile(jobFile(layout), installedJob('user'));
    const home = makeScratchDirectory('home');
    const { calls, code, stderr } = await runAgent({
      argv: ['service', child],
      home,
      layout,
      platform: 'darwin',
      uid: 501,
    });
    expect(code).toBe(EX_NOPERM);
    expect(stderr).toContain(`Run handspike-agent service ${child} with sudo.`);
    expect(calls).toEqual([]);
  });

  test('root’s start without the daemon is refused, since it would act on root’s own session', async () => {
    const layout = await scratchLayout();
    const { calls, code, stderr } = await runAgent({
      argv: ['service', 'start'],
      home: '/var/root',
      layout,
      platform: 'darwin',
      uid: 0,
    });
    expect(code).toBe(EX_USAGE);
    expect(stderr).toContain('as the account the Agent manages');
    expect(calls).toEqual([]);
  });

  test('root’s status without the daemon is refused, touching nothing under any home', async () => {
    const layout = await scratchLayout();
    const home = makeScratchDirectory('home');
    await mkdir(join(home, 'Library', 'LaunchAgents'), { recursive: true });
    await writeFile(guiAgentFile(home), 'a login-session agent root must not read');
    const { calls, code, stderr, stdout } = await runAgent({
      argv: ['service', 'status'],
      home,
      layout,
      platform: 'darwin',
      uid: 0,
    });
    expect(code).toBe(EX_USAGE);
    expect(stderr).toContain('No LaunchDaemon is installed');
    expect(stderr).toContain('service status');
    expect(stderr).toContain('login-session agent');
    expect(stdout).toBe('');
    expect(calls).toEqual([]);
    expect(underHome(home)).toEqual([]);
  });

  test('install as root refuses a development build before anything is touched', async () => {
    const layout = await scratchLayout();
    const { calls, code, stderr } = await runAgent({
      argv: ['service', 'install', '--account', 'user'],
      build: 'development',
      home: '/var/root',
      layout,
      platform: 'darwin',
      uid: 0,
    });
    expect(code).toBe(EX_USAGE);
    expect(stderr).toContain(
      'handspike-agent is a development build, so it cannot install a service that would outlive it. Build it with loom build, then run the built handspike-agent service install.',
    );
    expect(calls).toEqual([]);
    expect(await readdir(layout.daemonsFolder)).toEqual([]);
  });

  test('root’s uninstall and restart act on the daemon', async () => {
    const layout = await scratchLayout();
    await writeFile(jobFile(layout), installedJob('user'));
    const restart = await runAgent({
      argv: ['service', 'restart'],
      home: '/var/root',
      layout,
      platform: 'darwin',
      uid: 0,
      world: { loaded: true },
    });
    expect(restart.code).toBe(0);
    expect(restart.calls).toEqual([
      `launchctl print system/${label}`,
      `launchctl kickstart -k system/${label}`,
      `launchctl print system/${label}`,
      `launchctl print system/${label}`,
    ]);
    const uninstall = await runAgent({
      argv: ['service', 'uninstall'],
      home: '/var/root',
      layout,
      platform: 'darwin',
      uid: 0,
      world: { loaded: true },
    });
    expect(uninstall.code).toBe(0);
    expect(uninstall.calls).toEqual([
      `launchctl bootout system/${label}`,
      `launchctl print system/${label}`,
    ]);
    expect(await readdir(layout.daemonsFolder)).toEqual([]);
  });

  test('install without root falls back to the login session, saying how to move to the daemon', async () => {
    const layout = await scratchLayout();
    const home = makeScratchDirectory('home');
    const { calls, code, stderr } = await runAgent({
      argv: ['service', 'install'],
      home,
      layout,
      platform: 'darwin',
      uid: 501,
    });
    expect(code).toBe(0);
    expect(stderr).toContain('starts at login and stops at logout');
    expect(stderr).toContain(
      `sudo handspike-agent service install --account user --unit-state ${home}/.local/state/handspike-agent/state`,
    );
    expect(calls).toContain(`launchctl bootstrap gui/501 ${guiAgentFile(home)}`);
    expect(installedUnitVariables(await readFile(guiAgentFile(home), 'utf8'), 'launchd')).toEqual({
      HANDSPIKE_AGENT_LISTEN: '127.0.0.1:7421',
      HANDSPIKE_AGENT_STATE: `${home}/.local/state/handspike-agent/state`,
    });
  });

  test('install without root and with no desktop session writes the login-session agent to start at the next login, and succeeds', async () => {
    const layout = await scratchLayout();
    const home = makeScratchDirectory('home');
    const { calls, code, stderr, stdout } = await runAgent({
      argv: ['service', 'install'],
      home,
      layout,
      platform: 'darwin',
      uid: 501,
      world: { session: false },
    });
    expect(code, stderr).toBe(0);
    expect(stdout).toContain(`Installed ${label}. It starts at the next login.`);
    expect(calls).toContain('launchctl print gui/501');
    expect(calls.some((call) => call.startsWith('launchctl bootstrap'))).toBe(false);
    expect(installedUnitVariables(await readFile(guiAgentFile(home), 'utf8'), 'launchd')).toEqual({
      HANDSPIKE_AGENT_LISTEN: '127.0.0.1:7421',
      HANDSPIKE_AGENT_STATE: `${home}/.local/state/handspike-agent/state`,
    });
  });

  test('no desktop session does not hide a refused install over a changed unit with the same settings', async () => {
    const run = {
      argv: ['service', 'install'],
      home: makeScratchDirectory('home'),
      layout: await scratchLayout(),
      platform: 'darwin',
      uid: 501,
    } as const;
    expect((await runAgent(run)).code).toBe(0);
    const file = guiAgentFile(run.home);
    const changed = (await readFile(file, 'utf8')).replace(binary, '/other/program');
    await writeFile(file, changed);
    const { code, stderr } = await runAgent({ ...run, world: { session: false } });
    expect(code).not.toBe(0);
    expect(stderr).toContain('changed since');
    expect(stderr).not.toContain('next login');
    expect(await readFile(file, 'utf8')).toBe(changed);
  });

  test('install without root, with a desktop session, still fails when launchd refuses the agent', async () => {
    const layout = await scratchLayout();
    const home = makeScratchDirectory('home');
    const { code, stderr } = await runAgent({
      argv: ['service', 'install'],
      home,
      layout,
      platform: 'darwin',
      uid: 501,
      world: { bootstrapFails: true, session: true },
    });
    expect(code).not.toBe(0);
    expect(stderr).not.toContain('next login');
  });

  test('a non-root uninstall removes the login-session agent beside the daemon, naming its state folder', async () => {
    const layout = await scratchLayout();
    const home = makeScratchDirectory('home');
    const env = { HANDSPIKE_AGENT_STATE: '/srv/agent state' };
    const facts = { home, layout, platform: 'darwin', uid: 501 } as const;
    expect((await runAgent({ ...facts, argv: ['service', 'install'], env })).code).toBe(0);
    await writeFile(jobFile(layout), installedJob('user'));
    const { code, stderr } = await runAgent({ ...facts, argv: ['service', 'uninstall'] });
    expect(code).toBe(0);
    expect(stderr).toContain(
      "sudo handspike-agent service install --account user --unit-state '/srv/agent state'",
    );
    expect(await stat(guiAgentFile(home)).catch(() => 'gone')).toBe('gone');
  });

  test('a non-root uninstall names no state folder when the login-session agent’s file cannot be read', async () => {
    const layout = await scratchLayout();
    const home = makeScratchDirectory('home');
    const facts = { home, layout, platform: 'darwin', uid: 501 } as const;
    expect((await runAgent({ ...facts, argv: ['service', 'install'] })).code).toBe(0);
    await writeFile(guiAgentFile(home), 'changed by hand');
    const { code, stderr } = await runAgent({ ...facts, argv: ['service', 'uninstall'] });
    expect(code).toBe(0);
    expect(stderr).toContain('No pinned state folder was found');
    expect(stderr).toContain('sudo handspike-agent service install --account user.');
    expect(stderr).not.toContain('--unit-state');
  });

  test('a child with an input fault goes on to Loom, which reports the usage error', async () => {
    const layout = await scratchLayout();
    const { calls, code, stderr } = await runAgent({
      argv: ['service', 'install', '--bogus'],
      home: '/var/root',
      layout,
      platform: 'darwin',
      uid: 0,
    });
    expect(code).toBe(inputFault);
    expect(stderr).toContain('--bogus');
    expect(calls).toEqual([]);
    expect(await readdir(layout.daemonsFolder)).toEqual([]);
  });

  test('an unreadable installed job stops the install, naming the file', async () => {
    const layout = await scratchLayout();
    await writeFile(jobFile(layout), 'not a property list');
    const { code, stderr } = await runAgent({
      argv: ['service', 'install', '--account', 'user'],
      home: '/var/root',
      layout,
      platform: 'darwin',
      uid: 0,
    });
    expect(code).toBe(EX_CONFIG);
    expect(stderr).toContain(jobFile(layout));
    expect(await readFile(jobFile(layout), 'utf8')).toBe('not a property list');
  });
});

describe('on Linux', () => {
  test('install as root is refused with serve’s error before Loom acts', async () => {
    const layout = await scratchLayout();
    const home = makeScratchDirectory('home');
    const { calls, code, stderr } = await runAgent({
      argv: ['service', 'install'],
      home,
      layout,
      platform: 'linux',
      uid: 0,
    });
    expect(code).toBe(EX_NOPERM);
    expect(stderr).toContain('The Agent never runs as root.');
    expect(calls).toEqual([]);
    expect(await readdir(home)).toEqual([]);
  });

  test('install pins the state folder and address in Loom’s unit, and a reinstall keeps them', async () => {
    const layout = await scratchLayout();
    const home = makeScratchDirectory('home');
    const facts = { home, layout, platform: 'linux', uid: 1000 } as const;
    const env = {
      HANDSPIKE_AGENT_LISTEN: '127.0.0.2:7500',
      HANDSPIKE_AGENT_STATE: 'agent-state',
    };
    const first = await runAgent({ ...facts, argv: ['service', 'install'], env });
    expect(first.code).toBe(0);
    const unit = join(home, '.config', 'systemd', 'user', `${label}.service`);
    const pinned = {
      HANDSPIKE_AGENT_LISTEN: '127.0.0.2:7500',
      HANDSPIKE_AGENT_STATE: '/loom-test/agent-state',
    };
    expect(installedUnitVariables(await readFile(unit, 'utf8'), 'systemd')).toEqual(pinned);
    const second = await runAgent({ ...facts, argv: ['service', 'install'] });
    expect(second.code).toBe(0);
    expect(installedUnitVariables(await readFile(unit, 'utf8'), 'systemd')).toEqual(pinned);
  });

  test('install turns lingering on after Loom installs the unit, and warns when it cannot', async () => {
    const layout = await scratchLayout();
    const home = makeScratchDirectory('home');
    const { calls, code, stderr } = await runAgent({
      argv: ['service', 'install'],
      home,
      layout,
      platform: 'linux',
      uid: 1000,
      world: { loginctl: logind('no', false) },
    });
    expect(code).toBe(0);
    expect(calls).toContain(`systemctl --user restart ${label}.service`);
    expect(calls.filter((call) => call.startsWith('loginctl'))).toEqual([
      // Loom's own read of the session, for its result, then the Agent's.
      'loginctl show-user 1000 --property=State,Linger',
      'loginctl show-user 1000 --property=Linger',
      'loginctl enable-linger 1000',
    ]);
    expect(calls.indexOf('loginctl show-user 1000 --property=Linger')).toBeGreaterThan(
      calls.findLastIndex((call) => call.startsWith('systemctl')),
    );
    expect(stderr).toContain('sudo loginctl enable-linger 1000');
  });

  test.each([
    ['yes', /^ {2}lingering {2}on$/mu],
    ['no', /^ {2}lingering {2}off: the Agent stops when the account logs out/mu],
  ] as const)('status shows lingering as logind gives it: %s', async (linger, row) => {
    const facts = {
      home: makeScratchDirectory('home'),
      layout: await scratchLayout(),
      platform: 'linux',
      uid: 1000,
      world: { loginctl: logind(linger) },
    } as const;
    expect((await runAgent({ ...facts, argv: ['service', 'install'] })).code).toBe(0);
    const { code, stdout } = await runAgent({ ...facts, argv: ['service', 'status'] });
    expect(code).toBe(0);
    expect(stdout).toMatch(row);
  });

  test('install says it turned lingering on', async () => {
    const { code, stderr } = await runAgent({
      argv: ['service', 'install'],
      home: makeScratchDirectory('home'),
      layout: await scratchLayout(),
      platform: 'linux',
      uid: 1000,
      world: { loginctl: logind('no') },
    });
    expect(code).toBe(0);
    expect(stderr).toContain('Turned lingering on for user 1000');
  });

  test('a failed install does not touch lingering', async () => {
    const layout = await scratchLayout();
    const home = makeScratchDirectory('home');
    const { calls, code } = await runAgent({
      argv: ['service', 'install'],
      env: { HANDSPIKE_AGENT_LISTEN: '127.0.0.1:0' },
      home,
      layout,
      platform: 'linux',
      uid: 1000,
    });
    expect(code).toBe(EX_USAGE);
    expect(calls).toEqual([]);
  });

  test('a child with an input fault goes on to Loom, even as root', async () => {
    const layout = await scratchLayout();
    const { code, stderr } = await runAgent({
      argv: ['service', 'install', '--bogus'],
      home: '/root',
      layout,
      platform: 'linux',
      uid: 0,
    });
    expect(code).toBe(inputFault);
    expect(stderr).not.toContain('never runs as root');
  });
});
