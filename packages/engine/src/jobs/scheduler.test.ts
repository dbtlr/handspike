import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, test } from 'vite-plus/test';

import { scriptedExecutor } from '../executor/scripted.js';
import { scheduler } from './scheduler.js';

const ok = (stdout = '') => ({ code: 0, stdout, stderr: '' });
const label = 'dev.handspike.job.sync.abc';

test('a user timer must remain active and enabled and point at our service', async () => {
  const home = makeScratchDirectory('timer');
  let active = false;
  let enabled = true;
  let serviceHome = home;
  const executor = scriptedExecutor(home, {
    '/usr/bin/systemctl': ([scope, command, , unit], options) => {
      expect(scope).toBe('--user');
      expect(options?.env?.XDG_RUNTIME_DIR).toBe('/run/user/501');
      if (command === 'show') {
        const timer = unit?.endsWith('.timer');
        const root = timer ? home : serviceHome;
        return ok(
          `LoadState=loaded\nFragmentPath=${root}/.config/systemd/user/${unit}\n` +
            `ActiveState=${active && timer ? 'active' : 'inactive'}\nUnitFileState=${enabled ? 'enabled' : 'disabled'}\nNeedDaemonReload=no\nDropInPaths=\n`,
        );
      }
      if (command === 'enable' || command === 'disable') {
        active = command === 'enable';
      }
      return ok();
    },
  });
  const timer = scheduler(
    executor,
    'linux',
    false,
    '501',
    label,
    '/home/50% $test/runner.pl',
    'user',
  );
  expect(timer.files[0]?.text).toContain('ExecStart=/usr/bin/perl "/home/50%% $$test/runner.pl"');
  expect(timer.files[0]?.text).not.toContain('User=');
  expect(timer.files[1]?.text).toContain('OnCalendar=*-*-* *:*:00');
  await timer.start();
  expect(await timer.state()).toBe('active');
  enabled = false;
  expect(await timer.state()).toBe('inactive');
  serviceHome = '/elsewhere';
  await expect(timer.state()).rejects.toThrow(/another/);
});

test('a LaunchDaemon is registered only with the approved account and a root-owned install', async () => {
  const home = makeScratchDirectory('launchd');
  const path = `/Library/LaunchDaemons/${label}.plist`;
  let output = { code: 113, stdout: '', stderr: '' };
  const executor = scriptedExecutor(home, {
    '/bin/launchctl': ([verb, target]) => {
      expect(verb).toBe('print');
      expect(target).toBe(`system/${label}`);
      return output;
    },
    '/usr/bin/sudo': (args) => {
      expect(args).toEqual([
        '-k',
        '-A',
        '-u',
        'root',
        '--',
        '/bin/launchctl',
        'bootstrap',
        'system',
        path,
      ]);
      output = ok(
        `path = ${path}\nprogram = /usr/bin/perl\narguments = {\n/usr/bin/perl\n/a & b\n}\n`,
      );
      return ok();
    },
  });
  const daemon = scheduler(executor, 'macos', true, '501', label, '/a & b', 'user');
  expect(await daemon.state()).toBe('absent');
  await expect(daemon.start()).rejects.toThrow('needs sudo');
  const authorized = scheduler(
    { ...executor, sudoAuthorized: true },
    'macos',
    true,
    '501',
    label,
    '/a & b',
    'user',
  );
  expect(authorized.files[0]?.text).toContain('<key>UserName</key><string>user</string>');
  expect(authorized.files[0]?.text).toContain('<string>/a &amp; b</string>');
  await authorized.start();
  expect(await authorized.state()).toBe('active');
  output = ok('path = /elsewhere');
  await expect(authorized.state()).rejects.toThrow(/another/);
  output = { code: 1, stdout: '', stderr: 'permission denied' };
  await expect(authorized.state()).rejects.toThrow(/inspect/);
});

test('launchd cannot unload an active command even if its journal disappeared', async () => {
  const home = makeScratchDirectory('draining');
  const executor = scriptedExecutor(home, {
    '/bin/launchctl': () =>
      ok(
        `path = ${home}/Library/LaunchAgents/${label}.plist\nstate = running\narguments = {\n/usr/bin/perl\n/runner.pl\n}\n`,
      ),
  });
  const agent = scheduler(executor, 'macos', false, '501', label, '/runner.pl', 'user');
  await expect(agent.stop()).rejects.toThrow(/active/);
  expect(executor.calls.some(([, command]) => command === 'bootout')).toBe(false);
});
