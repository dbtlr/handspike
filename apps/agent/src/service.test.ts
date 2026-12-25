import { InvalidListenError } from '@handspike/service/listen.js';
import { NoStateFolderError } from '@handspike/service/state-folder.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import type { ServiceStatus } from '@loomcli/plugins/service';
import { describe, expect, test } from 'vite-plus/test';

import { agentApp } from './http/app.js';
import { mockHost } from './launch-daemon/mock-host.js';
import type { Script } from './launch-daemon/mock-host.js';
import { daemonPlist } from './launch-daemon/plist.js';
import { ListenNotLoopbackError } from './serve-rules.js';
import {
  agentService,
  ensureLingering,
  installedUnitVariables,
  InstalledUnitUnreadableError,
  loomUnitPath,
  parseUnitListen,
  probeService,
  serviceEnvironment,
  UnitListenPortError,
} from './service.js';

const scratchDirectory = (): string => makeScratchDirectory('agent-service');

// A unit as Loom's systemd backend writes it: each `Environment=` assignment in double quotes, with
// `\` and `"` escaped by a backslash, `%` doubled, and a newline, return, and tab written as `\n`,
// `\r`, and `\t`.
const systemdUnit = (lines: readonly string[]) =>
  [
    '[Unit]',
    'Description=Run the handspike Agent, which acts on this Node for the Hub.',
    'StartLimitIntervalSec=0',
    '',
    '[Service]',
    'ExecStart="/usr/local/bin/handspike-agent" "serve"',
    'WorkingDirectory=/home/user',
    'Restart=always',
    'RestartSec=10',
    'SuccessExitStatus=130 143',
    ...lines,
    'StandardOutput=append:/home/user/.local/state/handspike-agent.log',
    'StandardError=append:/home/user/.local/state/handspike-agent.log',
    '',
    '[Install]',
    'WantedBy=default.target',
    '',
  ].join('\n');

// A launchd agent as Loom's macOS backend writes it.
const launchdAgent = (state: string, listen: string) => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>dev.handspike.agent</string>
  <key>ProgramArguments</key>
  <array>
    <string>/usr/local/bin/handspike-agent</string>
    <string>serve</string>
  </array>
  <key>WorkingDirectory</key>
  <string>/Users/user</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>10</integer>
  <key>EnvironmentVariables</key>
  <dict>
    <key>HANDSPIKE_AGENT_LISTEN</key>
    <string>${listen}</string>
    <key>HANDSPIKE_AGENT_STATE</key>
    <string>${state}</string>
    <key>HOME</key>
    <string>/Users/user</string>
  </dict>
  <key>StandardOutPath</key>
  <string>/Users/user/.local/state/handspike-agent.log</string>
  <key>StandardErrorPath</key>
  <string>/Users/user/.local/state/handspike-agent.log</string>
</dict>
</plist>
`;

// A host installing as the account whose home is a new scratch folder, with a Loom unit already
// installed when `unit` is given.
const installer = async (
  platform: 'darwin' | 'linux',
  env: Record<string, string> = {},
  unit?: string,
) => {
  const home = `${scratchDirectory()}/home`;
  const facts = { cwd: '/work', env: { HOME: home, PATH: '/usr/bin', ...env }, platform };
  const { host } = await mockHost(facts);
  if (unit !== undefined) {
    await Bun.write(loomUnitPath(host), unit);
  }
  return { home, host };
};

// What status read from the manager about an installed unit at `unit`.
const installed = (unit: string): ServiceStatus => ({
  installed: true,
  label: 'dev.handspike.agent',
  notes: [],
  running: true,
  state: 'active',
  unit,
});

// Runs ensureLingering as user ID 1000 on Linux against the script.
const ensure = async (script: Script) => {
  const { calls, host } = await mockHost(
    { env: { HOME: '/home/user' }, platform: 'linux', uid: 1000 },
    script,
  );
  const notices: string[] = [];
  const warnings: string[] = [];
  await ensureLingering(host, {
    info: async (message) => {
      notices.push(message);
    },
    warn: async (message) => {
      warnings.push(message);
    },
  });
  return { calls, notices, warnings };
};

describe('parseUnitListen', () => {
  test('gives a loopback host and a port from 1 to 65535', () => {
    expect(parseUnitListen('127.0.0.1:7421')).toEqual({ hostname: '127.0.0.1', port: 7421 });
    expect(parseUnitListen('127.0.0.2:7421')).toEqual({ hostname: '127.0.0.2', port: 7421 });
    expect(parseUnitListen('[::1]:1')).toEqual({ hostname: '::1', port: 1 });
    expect(parseUnitListen('localhost:65535')).toEqual({ hostname: 'localhost', port: 65_535 });
  });

  test('refuses an address that is not a loopback address', () => {
    for (const value of [
      '0.0.0.0:7421',
      '192.0.2.10:7421',
      '[::]:7421',
      '[2001:db8::1]:7421',
      'node-a.example.com:7421',
    ]) {
      expect(() => parseUnitListen(value), value).toThrow(ListenNotLoopbackError);
    }
  });

  test('refuses port 0, which no one could find', () => {
    for (const value of ['127.0.0.1:0', '[::1]:00000']) {
      expect(() => parseUnitListen(value)).toThrow(UnitListenPortError);
    }
  });

  test('refuses an address that is not host:port', () => {
    for (const value of ['7421', '127.0.0.1', '127.0.0.1:65536', 'host:port', '']) {
      expect(() => parseUnitListen(value)).toThrow(InvalidListenError);
    }
  });
});

describe('installedUnitVariables', () => {
  test('reads both variables from a systemd unit, unquoted as Loom quotes them', () => {
    const text = systemdUnit([
      'Environment="HANDSPIKE_AGENT_LISTEN=127.0.0.1:7500"',
      String.raw`Environment="HANDSPIKE_AGENT_STATE=/srv/a \"b\"\\c%%d\ne\tf"`,
      'Environment="PATH=/usr/bin"',
    ]);
    expect(installedUnitVariables(text, 'systemd')).toEqual({
      HANDSPIKE_AGENT_LISTEN: '127.0.0.1:7500',
      HANDSPIKE_AGENT_STATE: '/srv/a "b"\\c%d\ne\tf',
    });
  });

  test('takes a later Environment line for a name over an earlier one, as systemd does', () => {
    const text = systemdUnit([
      'Environment="HANDSPIKE_AGENT_LISTEN=127.0.0.1:7500"',
      'Environment="HANDSPIKE_AGENT_STATE=/srv/early"',
      'Environment="HANDSPIKE_AGENT_STATE=/srv/late"',
    ]);
    expect(installedUnitVariables(text, 'systemd')?.HANDSPIKE_AGENT_STATE).toBe('/srv/late');
  });

  test('reads both variables from a launchd property list, Loom’s and the daemon’s', () => {
    expect(
      installedUnitVariables(launchdAgent('/Users/user/a&amp;b', '127.0.0.1:7500'), 'launchd'),
    ).toEqual({
      HANDSPIKE_AGENT_LISTEN: '127.0.0.1:7500',
      HANDSPIKE_AGENT_STATE: '/Users/user/a&b',
    });
    const daemon = daemonPlist({
      account: 'user',
      environment: [
        ['HANDSPIKE_AGENT_LISTEN', '0.0.0.0:7421'],
        ['HANDSPIKE_AGENT_STATE', '/srv/agent'],
      ],
      home: '/Users/user',
      label: 'dev.handspike.agent',
      words: ['/usr/local/bin/handspike-agent', 'serve'],
    });
    expect(installedUnitVariables(daemon, 'launchd')).toEqual({
      HANDSPIKE_AGENT_LISTEN: '0.0.0.0:7421',
      HANDSPIKE_AGENT_STATE: '/srv/agent',
    });
  });

  test('gives nothing for a unit that does not set both, or that it cannot read', () => {
    const cases: [string, 'launchd' | 'systemd'][] = [
      [systemdUnit(['Environment="HANDSPIKE_AGENT_LISTEN=127.0.0.1:7500"']), 'systemd'],
      [systemdUnit([]), 'systemd'],
      [
        systemdUnit([
          'Environment="HANDSPIKE_AGENT_LISTEN=127.0.0.1:7500"',
          'Environment=HANDSPIKE_AGENT_STATE=/unquoted',
        ]),
        'systemd',
      ],
      [
        systemdUnit([
          'Environment="HANDSPIKE_AGENT_LISTEN=127.0.0.1:7500"',
          String.raw`Environment="HANDSPIKE_AGENT_STATE=/a\qb"`,
        ]),
        'systemd',
      ],
      [
        launchdAgent('/srv/agent', '127.0.0.1:7500').replace('HANDSPIKE_AGENT_STATE', 'OTHER'),
        'launchd',
      ],
      ['<plist version="1.0"><dict>', 'launchd'],
      ['', 'launchd'],
      [launchdAgent('/srv/agent', '127.0.0.1:7500'), 'systemd'],
    ];
    for (const [text, kind] of cases) {
      expect(installedUnitVariables(text, kind)).toBeUndefined();
    }
  });
});

describe('loomUnitPath', () => {
  test('is the systemd user unit under XDG_CONFIG_HOME, else ~/.config, on Linux', async () => {
    const { host } = await mockHost({ env: { HOME: '/home/user' }, platform: 'linux' });
    expect(loomUnitPath(host)).toBe('/home/user/.config/systemd/user/dev.handspike.agent.service');
    const configured = await mockHost({
      env: { HOME: '/home/user', XDG_CONFIG_HOME: '/cfg' },
      platform: 'linux',
    });
    expect(loomUnitPath(configured.host)).toBe('/cfg/systemd/user/dev.handspike.agent.service');
    const relative = await mockHost({
      env: { HOME: '/home/user', XDG_CONFIG_HOME: 'cfg' },
      platform: 'linux',
    });
    expect(loomUnitPath(relative.host)).toBe(
      '/home/user/.config/systemd/user/dev.handspike.agent.service',
    );
  });

  test('is the launchd agent in ~/Library/LaunchAgents on macOS', async () => {
    const { host } = await mockHost({ env: { HOME: '/Users/user' }, platform: 'darwin' });
    expect(loomUnitPath(host)).toBe('/Users/user/Library/LaunchAgents/dev.handspike.agent.plist');
  });
});

describe('serviceEnvironment', () => {
  test('pins the default state folder and address on Linux, and nothing else', async () => {
    const { home, host } = await installer('linux');
    expect(serviceEnvironment(host)).toEqual({
      HANDSPIKE_AGENT_LISTEN: '127.0.0.1:7421',
      HANDSPIKE_AGENT_STATE: `${home}/.local/state/handspike-agent/state`,
    });
  });

  test('pins HOME and the login-session marker too on macOS, HOME from the installer’s home', async () => {
    const { home, host } = await installer('darwin');
    expect(serviceEnvironment(host)).toEqual({
      HANDSPIKE_AGENT_LISTEN: '127.0.0.1:7421',
      HANDSPIKE_AGENT_STATE: `${home}/.local/state/handspike-agent/state`,
      HANDSPIKE_AGENT_UNIT: 'login-session',
      HOME: home,
    });
  });

  test('takes the default state folder from XDG_STATE_HOME but never passes it on', async () => {
    const { host } = await installer('linux', { XDG_STATE_HOME: '/state' });
    expect(serviceEnvironment(host)).toEqual({
      HANDSPIKE_AGENT_LISTEN: '127.0.0.1:7421',
      HANDSPIKE_AGENT_STATE: '/state/handspike-agent/state',
    });
  });

  test('takes the installer’s values first, a relative state folder from its working folder', async () => {
    const unit = systemdUnit([
      'Environment="HANDSPIKE_AGENT_LISTEN=127.0.0.1:7500"',
      'Environment="HANDSPIKE_AGENT_STATE=/srv/old"',
    ]);
    const { host } = await installer(
      'linux',
      { HANDSPIKE_AGENT_LISTEN: '127.0.0.2:7600', HANDSPIKE_AGENT_STATE: 'data/agent' },
      unit,
    );
    expect(serviceEnvironment(host)).toEqual({
      HANDSPIKE_AGENT_LISTEN: '127.0.0.2:7600',
      HANDSPIKE_AGENT_STATE: '/work/data/agent',
    });
  });

  test('keeps the installed unit’s values when the installer sets none, so a reinstall keeps the state', async () => {
    const linux = await installer(
      'linux',
      { HANDSPIKE_AGENT_LISTEN: '' },
      systemdUnit([
        'Environment="HANDSPIKE_AGENT_LISTEN=127.0.0.1:7500"',
        'Environment="HANDSPIKE_AGENT_STATE=/srv/old"',
      ]),
    );
    expect(serviceEnvironment(linux.host)).toEqual({
      HANDSPIKE_AGENT_LISTEN: '127.0.0.1:7500',
      HANDSPIKE_AGENT_STATE: '/srv/old',
    });
    const darwin = await installer('darwin', {}, launchdAgent('/srv/old', '127.0.0.1:7500'));
    expect(serviceEnvironment(darwin.host)).toEqual({
      HANDSPIKE_AGENT_LISTEN: '127.0.0.1:7500',
      HANDSPIKE_AGENT_STATE: '/srv/old',
      HANDSPIKE_AGENT_UNIT: 'login-session',
      HOME: darwin.home,
    });
  });

  test('names HANDSPIKE_AGENT_STATE, not --state, when no state folder can be found', async () => {
    const { host } = await installer('linux', { HOME: '' });
    expect(() => serviceEnvironment(host)).toThrow(NoStateFolderError);
    expect(() => serviceEnvironment(host)).toThrow(
      /set HANDSPIKE_AGENT_STATE to the state folder\./u,
    );
    expect(() => serviceEnvironment(host)).not.toThrow(/--state/u);
  });

  test('refuses an installed unit it cannot read, naming the file, rather than reset the state', async () => {
    const { host } = await installer(
      'linux',
      {},
      systemdUnit(['Environment="HANDSPIKE_AGENT_LISTEN=127.0.0.1:7500"']),
    );
    expect(() => serviceEnvironment(host)).toThrow(InstalledUnitUnreadableError);
    expect(() => serviceEnvironment(host)).toThrow(loomUnitPath(host));
  });

  test('refuses a pinned port 0, from the installer or from the installed unit', async () => {
    const given = await installer('linux', { HANDSPIKE_AGENT_LISTEN: '127.0.0.1:0' });
    expect(() => serviceEnvironment(given.host)).toThrow(UnitListenPortError);
    const pinned = await installer(
      'linux',
      {},
      systemdUnit([
        'Environment="HANDSPIKE_AGENT_LISTEN=127.0.0.1:0"',
        'Environment="HANDSPIKE_AGENT_STATE=/srv/old"',
      ]),
    );
    expect(() => serviceEnvironment(pinned.host)).toThrow(UnitListenPortError);
    const bad = await installer('linux', { HANDSPIKE_AGENT_LISTEN: 'nowhere' });
    expect(() => serviceEnvironment(bad.host)).toThrow(InvalidListenError);
  });

  test('refuses an address that is not a loopback address, from the installer or from the installed unit', async () => {
    const given = await installer('linux', { HANDSPIKE_AGENT_LISTEN: '0.0.0.0:7421' });
    expect(() => serviceEnvironment(given.host)).toThrow(ListenNotLoopbackError);
    const pinned = await installer(
      'linux',
      {},
      systemdUnit([
        'Environment="HANDSPIKE_AGENT_LISTEN=192.0.2.10:7421"',
        'Environment="HANDSPIKE_AGENT_STATE=/srv/old"',
      ]),
    );
    expect(() => serviceEnvironment(pinned.host)).toThrow(ListenNotLoopbackError);
    const loopback = await installer('linux', { HANDSPIKE_AGENT_LISTEN: '[::1]:7421' });
    expect(serviceEnvironment(loopback.host).HANDSPIKE_AGENT_LISTEN).toBe('[::1]:7421');
  });

  test('is what the Agent tells Loom, with serve as the unit’s command and the log beside the state', () => {
    expect(agentService.environment).toBe(serviceEnvironment);
    expect(agentService.run).toEqual(['serve']);
    expect(agentService.label).toBe('dev.handspike.agent');
    expect(agentService.output).toBe('.local/state/handspike-agent.log');
  });
});

describe('probeService', () => {
  test('asks the Agent’s health at the address the installed unit sets, not the caller’s', async () => {
    const server = Bun.serve({
      fetch: agentApp({ readiness: () => undefined, version: '0.5.2' }).fetch,
      hostname: '127.0.0.1',
      port: 0,
    });
    try {
      const unit = `${scratchDirectory()}/agent.plist`;
      await Bun.write(unit, launchdAgent('/srv/agent', `127.0.0.1:${server.port}`));
      const { host } = await mockHost({
        env: { HANDSPIKE_AGENT_LISTEN: '127.0.0.1:1', HOME: '/Users/user' },
        platform: 'darwin',
      });
      const members = await probeService({
        host,
        result: installed(unit),
        signal: new AbortController().signal,
      });
      expect(members).toEqual({ health: 'ok, agent 0.5.2' });
    } finally {
      await server.stop(true);
    }
  });

  test('says so when a program other than the Agent answers there', async () => {
    const server = Bun.serve({
      fetch: () => Response.json({ program: 'hub', status: 'ok', version: '0.5.2' }),
      hostname: '127.0.0.1',
      port: 0,
    });
    try {
      const unit = `${scratchDirectory()}/agent.plist`;
      await Bun.write(unit, launchdAgent('/srv/agent', `127.0.0.1:${server.port}`));
      const { host } = await mockHost({ env: { HOME: '/Users/user' }, platform: 'darwin' });
      const members = await probeService({
        host,
        result: installed(unit),
        signal: new AbortController().signal,
      });
      expect(members).toEqual({ health: 'not the Agent: a hub answered at that address' });
    } finally {
      await server.stop(true);
    }
  });

  test('reports health unknown, with the reason, when the unit cannot be read', async () => {
    const unit = `${scratchDirectory()}/missing.plist`;
    const { host } = await mockHost({ env: { HOME: '/Users/user' }, platform: 'darwin' });
    const { health } = await probeService({
      host,
      result: installed(unit),
      signal: new AbortController().signal,
    });
    expect(health).toMatch(/^unknown: /u);
    expect(health).toContain(unit);
  });

  test.each([
    ['yes', { stdout: 'Linger=yes\n' }, 'on'],
    [
      'no',
      { stdout: 'Linger=no\n' },
      'off: the Agent stops when the account logs out. Run loginctl enable-linger to keep it running.',
    ],
    ['a failure', { code: 1 }, 'unknown'],
    ['another property', { stdout: 'Other=yes\n' }, 'unknown'],
  ])('reports lingering on Linux when loginctl answers %s', async (_, answer, value) => {
    const { calls, host } = await mockHost(
      { env: { HOME: '/home/user' }, platform: 'linux', uid: 1000 },
      () => answer,
    );
    const members = await probeService({
      host,
      result: installed(`${scratchDirectory()}/agent.service`),
      signal: new AbortController().signal,
    });
    expect(members.lingering).toBe(value);
    expect(calls).toEqual(['loginctl show-user 1000 --property=Linger']);
  });

  test('reports lingering unknown when loginctl cannot start', async () => {
    const { host } = await mockHost(
      { env: { HOME: '/home/user' }, platform: 'linux', uid: 1000 },
      () => {
        throw new Error('no loginctl');
      },
    );
    const members = await probeService({
      host,
      result: installed(`${scratchDirectory()}/agent.service`),
      signal: new AbortController().signal,
    });
    expect(members.lingering).toBe('unknown');
  });

  test('ends a loginctl that hangs when the run is cancelled', async () => {
    const cancelled = new AbortController();
    const { host } = await mockHost(
      { env: { HOME: '/home/user' }, platform: 'linux', uid: 1000 },
      async () => {
        cancelled.abort();
        return Promise.withResolvers<never>().promise;
      },
    );
    const members = await probeService({
      host,
      result: installed(`${scratchDirectory()}/agent.service`),
      signal: cancelled.signal,
    });
    expect(members.lingering).toBe('unknown');
  }, 2000);

  test('adds no lingering member on macOS, and asks no loginctl', async () => {
    const unit = `${scratchDirectory()}/agent.plist`;
    await Bun.write(unit, launchdAgent('/srv/agent', '127.0.0.1:1'));
    const { calls, host } = await mockHost({ env: { HOME: '/Users/user' }, platform: 'darwin' });
    const members = await probeService({
      host,
      result: installed(unit),
      signal: new AbortController().signal,
    });
    expect(Object.keys(members)).toEqual(['health']);
    expect(calls).toEqual([]);
  });
});

describe('ensureLingering', () => {
  test('does nothing more when lingering is on', async () => {
    expect(await ensure(() => ({ stdout: 'Linger=yes\n' }))).toEqual({
      calls: ['loginctl show-user 1000 --property=Linger'],
      notices: [],
      warnings: [],
    });
  });

  test('turns lingering on when it is off, and says so', async () => {
    expect(
      await ensure((call) => (call.includes('show-user') ? { stdout: 'Linger=no\n' } : {})),
    ).toEqual({
      calls: ['loginctl show-user 1000 --property=Linger', 'loginctl enable-linger 1000'],
      notices: [
        'Turned lingering on for user 1000, so the Agent keeps running when the account logs out.',
      ],
      warnings: [],
    });
  });

  test('warns that the Agent stops at logout, naming the fix, when lingering cannot be turned on', async () => {
    const { calls, warnings } = await ensure((call) =>
      call.includes('show-user') ? { stdout: 'Linger=no\n' } : { code: 1 },
    );
    expect(calls).toEqual([
      'loginctl show-user 1000 --property=Linger',
      'loginctl enable-linger 1000',
    ]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('stops when the account logs out');
    expect(warnings[0]).toContain('sudo loginctl enable-linger 1000');
  });

  test('tries to turn lingering on when loginctl cannot say, and warns when that fails too', async () => {
    const { calls, warnings } = await ensure(() => {
      throw new Error('no loginctl');
    });
    expect(calls).toEqual([
      'loginctl show-user 1000 --property=Linger',
      'loginctl enable-linger 1000',
    ]);
    expect(warnings[0]).toContain('sudo loginctl enable-linger 1000');
  });
});
