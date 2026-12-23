import type { Executor } from '../executor/executor.js';
import { childPath } from '../executor/path.js';
import { asRoot, requireSudo } from '../executor/sudo.js';
import { managerEnv, waitUntil, startWait } from '../formulas/adoption/service.js';
import type { SystemName } from '../formulas/adoption/shared.js';

type State = 'active' | 'inactive' | 'absent';
const activeJob = () => new Error('the job may still be active, apply again when it finishes');
/** The scheduler took the request to unload a schedule and has not finished it. */
export class StillUnloadingError extends Error {
  override name = 'StillUnloadingError';
}
export type Scheduler = {
  files: { path: string; text: string }[];
  state(): Promise<State>;
  start(): Promise<void>;
  stop(): Promise<void>;
  reload(): Promise<void>;
};

/** Changes run through sudo only in the system domain. Never echo program output. */
export async function change(
  executor: Executor,
  system: boolean,
  program: string,
  args: string[],
  {
    accepted = [0],
    ...options
  }: { accepted?: readonly number[]; input?: string; env?: Record<string, string> } = {},
) {
  if (system) {
    await requireSudo(executor);
  }
  const result = system
    ? await executor.run('/usr/bin/sudo', [...asRoot, '--', program, ...args], options)
    : await executor.run(program, args, options);
  if (!result || !accepted.includes(result.code)) {
    throw new Error(`could not change the schedule with ${program}`);
  }
}

const systemctl = '/usr/bin/systemctl';
const properties =
  '--property=LoadState,FragmentPath,UnitFileState,ActiveState,NeedDaemonReload,DropInPaths';

function systemd(
  executor: Executor,
  system: boolean,
  uid: string,
  label: string,
  runner: string,
  account: string,
): Scheduler {
  const folder = system ? '/etc/systemd/system' : childPath(executor.home, '.config/systemd/user');
  const service = `${label}.service`;
  const timer = `${label}.timer`;
  const word = runner.replaceAll(/["\\%$]/gu, (c) => (c === '%' || c === '$' ? c + c : `\\${c}`));
  const scope = system ? [] : ['--user'];
  const options = system ? {} : { env: managerEnv(uid) };
  const run = (...args: string[]) =>
    change(executor, system, systemctl, [...scope, ...args], options);
  async function state(unit: string, requireIdle = false): Promise<State> {
    const answer = await executor.run(systemctl, [...scope, 'show', properties, unit], options);
    const values = new Map(
      answer?.stdout
        .trim()
        .split('\n')
        .map((line) => {
          const i = line.indexOf('=');
          return [line.slice(0, i), line.slice(i + 1)];
        }),
    );
    if (
      answer &&
      [0, 4].includes(answer.code) &&
      values.get('LoadState') === 'not-found' &&
      (values.get('ActiveState') === 'inactive' || values.get('ActiveState') === 'failed')
    ) {
      return 'absent';
    }
    if (answer?.code !== 0 || !values.get('LoadState') || !values.get('ActiveState')) {
      throw new Error(`could not inspect the systemd unit ${unit}`);
    }
    if (values.get('FragmentPath') !== childPath(folder, unit) || values.get('DropInPaths')) {
      throw new Error(`another definition controls ${unit}`);
    }
    if (
      requireIdle &&
      values.get('ActiveState') !== 'inactive' &&
      values.get('ActiveState') !== 'failed'
    ) {
      throw activeJob();
    }
    return values.get('LoadState') === 'loaded' &&
      values.get('NeedDaemonReload') === 'no' &&
      (unit === service ||
        (values.get('ActiveState') === 'active' && values.get('UnitFileState') === 'enabled'))
      ? 'active'
      : 'inactive';
  }
  const reload = () => run('daemon-reload');
  return {
    files: [
      {
        path: childPath(folder, service),
        text: `[Service]\n${system ? `User=${account}\n` : ''}ExecStart=/usr/bin/perl "${word}"\n`,
      },
      {
        path: childPath(folder, timer),
        text: '[Timer]\nOnActiveSec=1s\nOnCalendar=*-*-* *:*:00\nAccuracySec=1s\n\n[Install]\nWantedBy=timers.target\n',
      },
    ],
    async state() {
      const schedule = await state(timer);
      const command = await state(service);
      if (schedule === command) {
        return schedule;
      }
      return 'inactive';
    },
    async start() {
      await reload();
      await run('enable', '--now', timer);
    },
    async stop() {
      await state(service, true);
      if ((await state(timer)) !== 'absent') {
        await run('disable', '--now', timer);
      }
    },
    reload,
  };
}

function xml(value: string) {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

function launchd(
  executor: Executor,
  system: boolean,
  uid: string,
  label: string,
  runner: string,
  account: string,
): Scheduler {
  const domain = system ? 'system' : `gui/${uid}`;
  const target = `${domain}/${label}`;
  const folder = system
    ? '/Library/LaunchDaemons'
    : childPath(executor.home, 'Library/LaunchAgents');
  const path = childPath(folder, `${label}.plist`);
  const text = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>Label</key><string>${label}</string>
${system ? `<key>UserName</key><string>${xml(account)}</string>` : ''}
<key>ProgramArguments</key><array>
<string>/usr/bin/perl</string><string>${xml(runner)}</string>
</array>
<key>RunAtLoad</key><true/>
<key>StartInterval</key><integer>60</integer>
</dict></plist>
`;
  const launchctl = '/bin/launchctl';
  async function state(requireIdle = false): Promise<State> {
    const answer = await executor.run(launchctl, ['print', target]);
    if (answer?.code === 113 || (!system && (answer?.code === 112 || answer?.code === 125))) {
      return 'absent';
    }
    if (answer?.code !== 0) {
      throw new Error(`could not inspect ${target} with launchctl`);
    }
    const lines = new Set(answer.stdout.split('\n').map((line) => line.trim()));
    if (!lines.has(`path = ${path}`) || !lines.has(runner)) {
      throw new Error(`another definition controls ${target}`);
    }
    if (requireIdle && lines.has('state = running')) {
      throw activeJob();
    }
    return 'active';
  }
  return {
    files: [{ path, text }],
    state,
    start: () => change(executor, system, launchctl, ['bootstrap', domain, path]),
    async stop() {
      if ((await state(true)) === 'absent') {
        return;
      }
      // 36 says that an unload is already in progress.
      await change(executor, system, launchctl, ['bootout', target], { accepted: [0, 36] });
      // launchd is unloading the job from here on, also when its state cannot be read.
      let gone;
      try {
        gone = await waitUntil(async () => (await state()) === 'absent', startWait);
      } catch (cause) {
        throw new StillUnloadingError(`could not confirm that launchd unloaded ${target}`, {
          cause,
        });
      }
      if (!gone) {
        throw new StillUnloadingError(`launchd still holds ${target}`);
      }
    },
    reload: () => Promise.resolve(),
  };
}

export function scheduler(
  executor: Executor,
  os: SystemName,
  system: boolean,
  uid: string,
  label: string,
  runner: string,
  account: string,
): Scheduler {
  if (/[\r\n]/u.test(runner)) {
    throw new Error('cannot install a schedule under this home folder');
  }
  if (os === 'linux') {
    return systemd(executor, system, uid, label, runner, account);
  }
  return launchd(executor, system, uid, label, runner, account);
}
