import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { describe, expect, test } from 'vite-plus/test';

import type { RunOptions } from '../../executor/executor.js';
import { operation } from '../../formula/formula.js';
import { fails, ok, rootedExecutor, runWith } from './fixtures.js';
import { agentService, readLoomUnit } from './service.js';
import type { ServiceInputs } from './service.js';

const label = 'dev.handspike.agent';
const listen = '10.0.0.5:7421';
const installer = '/usr/local/libexec/handspike/handspike-agent';

/** A systemd user unit as Loom's service plugin writes it. */
const loomUnit = (words: string[], variables: Record<string, string>): string =>
  [
    '[Unit]',
    'Description=Run the handspike Agent, which acts on this Node for the Hub.',
    'StartLimitIntervalSec=0',
    '',
    '[Service]',
    `ExecStart=${words.map((word) => `"${word.replaceAll('$', '$$$$').replaceAll('%', '%%')}"`).join(' ')}`,
    'WorkingDirectory=/home/user',
    'Restart=always',
    'RestartSec=10',
    'SuccessExitStatus=130 143',
    ...Object.entries(variables).map(([name, value]) => `Environment="${name}=${value}"`),
    'StandardOutput=append:/home/user/.local/state/handspike-agent.log',
    '',
    '[Install]',
    'WantedBy=default.target',
    '',
  ].join('\n');

describe('on Linux', () => {
  /** The account's home, a unit Loom would write there, and systemd's answer to is-active. */
  function linux(options: { active?: boolean; linger?: 'yes' | 'no' } = {}) {
    const root = makeScratchDirectory('service-linux');
    const home = join(root, 'home/user');
    const agent = join(home, '.local/bin/handspike-agent');
    const state = join(home, '.local/state/handspike-agent/state');
    const unitFile = join(home, '.config/systemd/user', `${label}.service`);
    const world = { active: options.active ?? false };
    const installs: { env: RunOptions['env'] }[] = [];
    const writeUnit = (words = [agent, 'serve'], at = listen, folder = state) => {
      mkdirSync(dirname(unitFile), { recursive: true });
      writeFileSync(
        unitFile,
        loomUnit(words, { HANDSPIKE_AGENT_LISTEN: at, HANDSPIKE_AGENT_STATE: folder }),
      );
    };
    const executor = rootedExecutor(
      root,
      {
        id: () => ok('1001\n'),
        loginctl: (args) => {
          expect(args).toEqual(['show-user', '1001', '--property=Linger']);
          return ok(`Linger=${options.linger ?? 'yes'}\n`);
        },
        systemctl: (args, opts) => {
          expect(opts?.env?.XDG_RUNTIME_DIR).toBe('/run/user/1001');
          expect(args).toEqual(['--user', 'is-active', `${label}.service`]);
          return world.active ? ok('active\n') : { code: 3, stdout: 'inactive\n', stderr: '' };
        },
        [agent]: (args, opts) => {
          installs.push({ env: opts?.env });
          expect(args).toEqual(['service', 'install']);
          writeUnit(
            [agent, 'serve'],
            opts?.env?.HANDSPIKE_AGENT_LISTEN,
            opts?.env?.HANDSPIKE_AGENT_STATE,
          );
          world.active = true;
          return ok();
        },
      },
      home,
    );
    const inputs: ServiceInputs = { system: 'linux', account: 'user', agent, listen, state };
    const run = () => runWith(executor, [operation(agentService, inputs)], join(root, 'backups'));
    return { agent, executor, installs, run, state, unitFile, world, writeUnit };
  }

  test('a missing unit is installed by the account’s Agent with the address and state folder', async () => {
    const { installs, run, state } = linux();
    expect(await run()).toEqual([expect.objectContaining({ status: 'completed' })]);
    expect(installs).toEqual([
      {
        env: {
          HANDSPIKE_AGENT_LISTEN: listen,
          HANDSPIKE_AGENT_STATE: state,
          XDG_RUNTIME_DIR: '/run/user/1001',
        },
      },
    ]);
  });

  test('an install where the account does not linger completes, saying the Agent stops when its last session ends', async () => {
    const lingers = linux();
    expect((await lingers.run())[0]?.detail).not.toMatch(/lingering/u);
    const [result] = await linux({ linger: 'no' }).run();
    expect(result?.status).toBe('completed');
    expect(result?.detail).toMatch(
      /lingering is off for user, so the Agent stops when their last session ends and starts at their next login/u,
    );
  });

  test('the unit as desired, running, holds', async () => {
    const { executor, run, writeUnit } = linux({ active: true });
    writeUnit();
    expect((await run())[0]).toMatchObject({ status: 'completed', detail: 'already holds' });
    expect(executor.calls.map(([program]) => program)).toEqual(['id', 'systemctl']);
  });

  test('a unit that names another address, state folder, or program is installed again', async () => {
    for (const unit of [
      { at: '127.0.0.1:7421' },
      { folder: '/srv/state' },
      { words: ['/usr/bin/handspike-agent', 'serve'] },
    ]) {
      const { installs, run, writeUnit, agent, state } = linux({ active: true });
      writeUnit(unit.words ?? [agent, 'serve'], unit.at ?? listen, unit.folder ?? state);
      expect((await run())[0]?.status).toBe('completed');
      expect(installs).toHaveLength(1);
    }
  });

  test('the unit as desired, not running, is installed again, which starts it', async () => {
    const { installs, run, writeUnit } = linux({ active: false });
    writeUnit();
    expect((await run())[0]?.status).toBe('completed');
    expect(installs).toHaveLength(1);
  });

  test('a unit it cannot read, or a link at the unit, is an unknown shape', async () => {
    const garbled = linux();
    mkdirSync(dirname(garbled.unitFile), { recursive: true });
    writeFileSync(garbled.unitFile, '[Service]\nExecStart=handspike-agent serve\n');
    const [onGarbled] = await garbled.run();
    expect(onGarbled?.status).toBe('failed');
    expect(onGarbled?.detail).toContain('does not know this shape');
    expect(garbled.installs).toEqual([]);

    const linked = linux();
    mkdirSync(dirname(linked.unitFile), { recursive: true });
    symlinkSync('/etc/elsewhere', linked.unitFile);
    expect((await linked.run())[0]?.status).toBe('failed');
  });
});

describe('on macOS', () => {
  type Job = {
    ProgramArguments: string[];
    EnvironmentVariables: Record<string, string>;
    UserName: string;
  };

  /** The daemon's job as root reads it through plutil, and launchd's answer to print. */
  function macos(
    options: {
      running?: boolean;
      installFails?: boolean;
      plutilFails?: boolean;
      /** How many prints after the install launchd still reports the job as not running. */
      startsAfterPrints?: number;
    } = {},
  ) {
    const root = makeScratchDirectory('service-macos');
    const agent = '/Users/user/.local/bin/handspike-agent';
    const state = '/Users/user/.local/state/handspike-agent/state';
    const plist = `/Library/LaunchDaemons/${label}.plist`;
    const world: { job: Job | null; running: boolean; printsUntilRunning: number } = {
      job: null,
      printsUntilRunning: 0,
      running: options.running ?? false,
    };
    const installs: string[][] = [];
    const executor = rootedExecutor(root, {
      plutil: (args) => {
        expect(args).toEqual(['-convert', 'json', '-o', '-', plist]);
        return options.plutilFails === true
          ? fails(1, 'Property List error: Unexpected character')
          : ok(JSON.stringify(world.job));
      },
      launchctl: (args) => {
        expect(args).toEqual(['print', `system/${label}`]);
        if (world.job === null) {
          return fails(113, 'Could not find service');
        }
        if (world.printsUntilRunning > 0) {
          world.printsUntilRunning -= 1;
          world.running = world.printsUntilRunning === 0;
        }
        return ok(
          `system/${label} = {\n\tstate = ${world.running ? 'running' : 'not running'}\n}\n`,
        );
      },
      [installer]: (args) => {
        installs.push([...args]);
        if (options.installFails === true) {
          return fails(64, '--unit-program must name an existing file');
        }
        setJob({
          ProgramArguments: [args[args.indexOf('--unit-program') + 1] ?? '', 'serve'],
          EnvironmentVariables: {
            HANDSPIKE_AGENT_LISTEN: args[args.indexOf('--unit-listen') + 1] ?? '',
            HANDSPIKE_AGENT_STATE: args[args.indexOf('--unit-state') + 1] ?? '',
          },
          UserName: args[args.indexOf('--account') + 1] ?? '',
        });
        world.printsUntilRunning = options.startsAfterPrints ?? 0;
        world.running = world.printsUntilRunning === 0;
        return ok();
      },
    });
    const setJob = (job: Job) => {
      world.job = job;
      mkdirSync(dirname(executor.onDisk(plist)), { recursive: true });
      writeFileSync(executor.onDisk(plist), '<plist/>');
    };
    const desired: Job = {
      ProgramArguments: [agent, 'serve'],
      EnvironmentVariables: {
        HANDSPIKE_AGENT_LISTEN: listen,
        HANDSPIKE_AGENT_STATE: state,
        HOME: '/Users/user',
      },
      UserName: 'user',
    };
    const inputs: ServiceInputs = {
      system: 'macos',
      unit: 'daemon',
      account: 'user',
      agent,
      listen,
      state,
      installer,
    };
    const run = () => runWith(executor, [operation(agentService, inputs)], join(root, 'backups'));
    return { agent, desired, executor, installs, run, setJob, state, world };
  }

  test('a missing daemon is installed by root through the checked installer, naming the account’s copy', async () => {
    const { agent, installs, run, state } = macos();
    expect(await run()).toEqual([expect.objectContaining({ status: 'completed' })]);
    expect(installs).toEqual([
      [
        'service',
        'install',
        '--account',
        'user',
        '--unit-listen',
        listen,
        '--unit-state',
        state,
        '--unit-program',
        agent,
      ],
    ]);
  });

  test('the daemon as desired, running as the account, holds', async () => {
    const { desired, executor, run, setJob } = macos({ running: true });
    setJob(desired);
    expect((await run())[0]).toMatchObject({ status: 'completed', detail: 'already holds' });
    expect(executor.calls.map(([program]) => program)).toEqual(['plutil', 'launchctl']);
  });

  test('a daemon that runs as another account, or is not running, is installed again', async () => {
    const other = macos({ running: true });
    other.setJob({ ...other.desired, UserName: 'admin' });
    expect((await other.run())[0]?.status).toBe('completed');
    expect(other.installs).toHaveLength(1);

    const stopped = macos({ running: false });
    stopped.setJob(stopped.desired);
    expect((await stopped.run())[0]?.status).toBe('completed');
    expect(stopped.installs).toHaveLength(1);
  });

  test('a daemon launchd reports running only a moment after the install still completes', async () => {
    const { run } = macos({ startsAfterPrints: 3 });
    expect((await run())[0]).toMatchObject({ status: 'completed' });
  });

  test('an install that fails fails the operation with its output', async () => {
    const { run } = macos({ installFails: true });
    const [result] = await run();
    expect(result?.status).toBe('failed');
    expect(result?.detail).toContain('--unit-program must name an existing file');
  });

  test('a job plutil cannot read is an unknown shape, and nothing is installed', async () => {
    const { desired, installs, run, setJob } = macos({ plutilFails: true });
    setJob(desired);
    const [result] = await run();
    expect(result?.status).toBe('failed');
    expect(result?.detail).toContain('does not know this shape');
    expect(installs).toEqual([]);
  });
});

describe("on macOS, in the account's login session", () => {
  type Job = { ProgramArguments: string[]; EnvironmentVariables: Record<string, string> };

  /**
   * The account's login-session agent as the account reads it through plutil, and launchd's
   * answers in the account's `gui/<uid>` domain, which exists only while the account has a desktop
   * session.
   */
  function session(options: { session: boolean; running?: boolean; installFails?: boolean }) {
    const root = makeScratchDirectory('service-login-session');
    const home = join(root, 'Users/user');
    const agent = join(home, '.local/bin/handspike-agent');
    const state = join(home, '.local/state/handspike-agent/state');
    const plist = join(home, 'Library/LaunchAgents', `${label}.plist`);
    const world: { job: Job | null; running: boolean } = {
      job: null,
      running: options.running ?? false,
    };
    const installs: { args: readonly string[]; env: RunOptions['env'] }[] = [];
    const noDomain = fails(125, 'Domain does not support specified action');
    const executor = rootedExecutor(
      root,
      {
        id: () => ok('502\n'),
        plutil: (args) => {
          expect(args).toEqual(['-convert', 'json', '-o', '-', plist]);
          return ok(JSON.stringify(world.job));
        },
        launchctl: (args) => {
          if (!options.session) {
            return noDomain;
          }
          if (args[1] === 'gui/502') {
            return ok('gui/502 = {\n}\n');
          }
          expect(args).toEqual(['print', `gui/502/${label}`]);
          if (world.job === null) {
            return fails(113, 'Could not find service');
          }
          return ok(
            `gui/502/${label} = {\n\tstate = ${world.running ? 'running' : 'waiting'}\n}\n`,
          );
        },
        [agent]: (args, opts) => {
          installs.push({ args, env: opts?.env });
          if (options.installFails === true) {
            return fails(78, 'The unit could not be written');
          }
          world.job = {
            EnvironmentVariables: {
              HANDSPIKE_AGENT_LISTEN: opts?.env?.HANDSPIKE_AGENT_LISTEN ?? '',
              HANDSPIKE_AGENT_STATE: opts?.env?.HANDSPIKE_AGENT_STATE ?? '',
              HANDSPIKE_AGENT_UNIT: 'login-session',
              HOME: home,
            },
            ProgramArguments: [agent, 'serve'],
          };
          mkdirSync(dirname(plist), { recursive: true });
          writeFileSync(plist, '<plist/>');
          world.running = options.session;
          return ok();
        },
      },
      home,
    );
    const inputs: ServiceInputs = {
      system: 'macos',
      unit: 'login-session',
      account: 'user',
      agent,
      listen,
      state,
    };
    const run = () => runWith(executor, [operation(agentService, inputs)], join(root, 'backups'));
    return { executor, installs, run, state, world };
  }

  test('with a desktop session, the account installs and starts its own login-session agent, through no root', async () => {
    const { installs, run, state } = session({ session: true });
    const [result] = await run();
    expect(result).toMatchObject({ status: 'completed' });
    expect(result?.detail).toMatch(/started the login-session agent/u);
    expect(installs).toEqual([
      {
        args: ['service', 'install'],
        env: { HANDSPIKE_AGENT_LISTEN: listen, HANDSPIKE_AGENT_STATE: state },
      },
    ]);
  });

  test('with no desktop session, the agent is installed to start at the next login, which completes the operation and says so', async () => {
    const { installs, run } = session({ session: false });
    const [result] = await run();
    expect(result?.status).toBe('completed');
    expect(result?.detail).toMatch(
      /user has no desktop session, so it starts at their next login/u,
    );
    expect(installs).toHaveLength(1);
  });

  test('installed as desired with no desktop session holds, and nothing is installed again', async () => {
    const first = session({ session: false });
    await first.run();
    const [again] = await first.run();
    expect(again).toMatchObject({ detail: 'already holds', status: 'completed' });
    expect(first.installs).toHaveLength(1);
  });

  test('with a desktop session, an agent installed but not running is installed again, and an install that fails fails', async () => {
    const stopped = session({ session: true });
    await stopped.run();
    stopped.world.running = false;
    expect((await stopped.run())[0]?.status).toBe('completed');
    expect(stopped.installs).toHaveLength(2);

    const failing = session({ installFails: true, session: false });
    const [result] = await failing.run();
    expect(result?.status).toBe('failed');
    expect(result?.detail).toContain('The unit could not be written');
  });
});

test('agent.service is named for the account, and macOS needs the installer', () => {
  const base = {
    account: 'user',
    agent: '/home/user/.local/bin/handspike-agent',
    listen,
    state: '/home/user/state',
  };
  const op = operation(agentService, { ...base, system: 'linux' });
  expect(op.id).toBe('agent.service:user');
  expect([agentService.privilege, agentService.version]).toEqual(['sudo', 1]);
  // @ts-expect-error -- macOS's daemon needs the installer, which the schema enforces at run time too.
  expect(() => operation(agentService, { ...base, system: 'macos', unit: 'daemon' })).toThrow();
  expect(() =>
    // @ts-expect-error -- a login-session agent runs no installer of root's.
    operation(agentService, { ...base, system: 'macos', unit: 'login-session', installer: '/x' }),
  ).toThrow();
  expect(() => operation(agentService, { ...base, system: 'linux', listen: 'nowhere' })).toThrow();
  expect(() => operation(agentService, { ...base, system: 'linux', state: 'state' })).toThrow();
});

test('a Loom unit’s escaped words and variables read back as written', () => {
  const text = [
    '[Service]',
    String.raw`ExecStart="/opt/a \"b\"/agent$$" "100%%" "serve"`,
    String.raw`Environment="HANDSPIKE_AGENT_STATE=/srv/a\tb %% c"`,
    'Environment="HANDSPIKE_AGENT_STATE=/srv/later"',
  ].join('\n');
  expect(readLoomUnit(text)).toEqual({
    words: ['/opt/a "b"/agent$', '100%', 'serve'],
    variables: { HANDSPIKE_AGENT_STATE: '/srv/later' },
    account: null,
  });
  expect(readLoomUnit(String.raw`ExecStart="/opt/a""serve"`)).toBeUndefined();
  expect(readLoomUnit('ExecStart="/opt/a" "100%"')).toBeUndefined();
  expect(readLoomUnit('Environment="X=1"')).toBeUndefined();
});

test('a variable keeps its $$, which Loom escapes only in ExecStart=', () => {
  const text = [
    'ExecStart="/opt/agent" "serve"',
    String.raw`Environment="HANDSPIKE_AGENT_STATE=/srv/a$$b\\c"`,
  ].join('\n');
  expect(readLoomUnit(text)?.variables).toEqual({ HANDSPIKE_AGENT_STATE: String.raw`/srv/a$$b\c` });
});
