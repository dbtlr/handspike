import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { expect } from 'vite-plus/test';

type Operator = {
  devices: Record<string, string>;
  /** The whole environment for a run in which ssh reads this settings file. */
  environment: (config: string) => Record<string, string | undefined>;
  folder: string;
  /** The command line that starts Handspike. */
  handspike: string[];
  os: string;
  state: string;
  /** Settings that trust the Node, and settings that trust no machine. */
  settings: { doubting: string; trusting: string };
};

/**
 * Opens sessions on a real Node, where no Hub service and no Agent runs. The hub key logs in to
 * dev, web and the starting login, and is refused by db.
 */
export async function proveSessions(operator: Operator, user: string, address: string) {
  const { devices, environment, folder, handspike, os, settings, state } = operator;
  const route = (login: string, to = 'node-b') => ({
    os,
    ssh: {
      accounts: { db: [], dev: [], [user]: [], web: [] },
      address: to,
      connectAs: 'nobody',
      default: login,
    },
  });
  const nodes = {
    'node-a': route('dev'),
    'node-b': route(user),
    'node-c': route('dev', 'nowhere.invalid'),
  };
  writeFileSync(join(folder, 'fleet.json'), JSON.stringify({ nodes }));

  const variant = (name: string, change: (text: string) => string) => {
    const path = join(folder, name);
    writeFileSync(path, change(readFileSync(settings.trusting, 'utf8')));
    return path;
  };
  // Settings that an operator may keep for a tunnel, each of which would leave the work undone.
  const tunnel = variant('settings-tunnel', (text) =>
    [
      'SessionType none',
      'ForkAfterAuthentication yes',
      'StdinNull yes',
      'RequestTTY force',
      'RemoteCommand echo replaced',
      'ControlMaster auto',
      'LogVerbose *:*:*',
      'LocalForward 47022 localhost:22',
      text.replace('ControlPath none', `ControlPath "${join(folder, 'control')}"`),
    ].join('\n'),
  );
  const wrongHosts = join(folder, 'wrong-hosts');
  writeFileSync(wrongHosts, `${address} ${devices.laptop?.split(' ').slice(0, 2).join(' ')}\n`);
  const changed = variant(
    'settings-changed',
    (text) =>
      `HostKeyAlgorithms ssh-ed25519\n${text.replace(/^UserKnownHostsFile .*$/mu, `UserKnownHostsFile "${wrongHosts}"`)}`,
  );

  // This ssh would log in to any machine that answers behind the ProxyCommand.
  const exempt = join(folder, 'settings-exempt');
  writeFileSync(
    exempt,
    `NoHostAuthenticationForProxyCommand yes\nProxyCommand /usr/bin/nc ${address} 22\n${readFileSync(changed, 'utf8')}`,
  );

  const argv = (args: string[]) => {
    const [node = '', ...rest] = args;
    return [...handspike, 'ssh', node, '--state', state, '--fleet', folder, ...rest];
  };
  async function once(args: string[], input: Uint8Array, config: string) {
    const child = Bun.spawn(argv(args), {
      env: environment(config),
      stderr: 'pipe',
      stdin: input,
      stdout: 'pipe',
      timeout: 60_000,
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).bytes(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    return { code, stderr, stdout: Buffer.from(stdout) };
  }
  /** Tries again while the Node drops connections, which it does after the refused logins here. */
  async function ssh(args: string[], input = new Uint8Array(), config = settings.trusting) {
    let result = await once(args, input, config);
    for (let left = 10; left > 0 && result.stderr.includes('dropped the connection'); left -= 1) {
      // eslint-disable-next-line no-await-in-loop
      await Bun.sleep(4000);
      // eslint-disable-next-line no-await-in-loop
      result = await once(args, input, config);
    }
    return result;
  }
  const said = async (args: string[], config?: string) => {
    const { code, stdout } = await ssh(args, undefined, config);
    return [code, stdout.toString().trim()];
  };

  // Each Node has a default of its own, and a listed account can be named.
  expect(await said(['node-a', '--', 'id', '-un'])).toEqual([0, 'dev']);
  expect(await said(['node-b', '--', 'id', '-un'])).toEqual([0, user]);
  expect(await said(['node-b', '--user', 'web', '--', 'id', '-un'])).toEqual([0, 'web']);

  // Status, input and output are those of the command.
  for (const code of [1, 3, 126, 127, 130, 255]) {
    // eslint-disable-next-line no-await-in-loop
    expect(await ssh(['node-a', '--', `exit ${String(code)}`])).toMatchObject({ code, stderr: '' });
  }
  const bytes = crypto.getRandomValues(new Uint8Array(60_000));
  const echoed = await ssh(['node-a', '--', 'cat'], bytes, tunnel);
  expect([echoed.code, echoed.stdout.equals(bytes)]).toEqual([0, true]);
  expect(await said(['node-a', '--', 'tty; exit 4'], tunnel)).toEqual([4, 'not a tty']);

  // Whatever goes wrong before the login says why, and leaves no line.
  const kept = readFileSync(join(state, 'sessions.jsonl'), 'utf8');
  const unlisted = await ssh(['node-a', '--user', 'nobody', '--', 'true']);
  expect([unlisted.code, unlisted.stderr]).toEqual([1, expect.stringContaining('db, dev')]);
  const unknown = await ssh(['node-d', '--', 'true']);
  expect([unknown.code, unknown.stderr]).toEqual([1, expect.stringContaining('node-d')]);
  const nowhere = await ssh(['node-c', '--', 'true']);
  expect([nowhere.code, nowhere.stderr]).toEqual([255, expect.stringContaining('resolve')]);
  for (const config of [settings.doubting, changed, exempt]) {
    // eslint-disable-next-line no-await-in-loop
    const untrusted = await ssh(['node-a', '--', 'true'], undefined, config);
    expect([untrusted.code, untrusted.stderr]).toEqual([
      255,
      expect.stringContaining('known_hosts'),
    ]);
  }
  const survey = Bun.spawn(
    [...handspike, 'access', 'plan', '--node', 'node-b', '--state', state, '--fleet', folder],
    { env: environment(exempt), stderr: 'pipe', stdin: 'ignore', stdout: 'pipe' },
  );
  expect(await new Response(survey.stderr).text()).toContain('known_hosts');
  const refused = await ssh(['node-a', '--user', 'db', '--', 'true']);
  expect([refused.code, refused.stderr]).toEqual([255, expect.stringContaining('login to db')]);
  expect(readFileSync(join(state, 'sessions.jsonl'), 'utf8')).toBe(kept);

  // A session is a real terminal, whose Ctrl-C belongs to the shell on the Node.
  let screen = '';
  const decoder = new TextDecoder();
  const shown = async (pattern: RegExp) => {
    for (let left = 200; left > 0 && !pattern.test(screen); left -= 1) {
      // eslint-disable-next-line no-await-in-loop
      await Bun.sleep(100);
    }
    expect(screen).toMatch(pattern);
  };
  await said(['node-a', '--', 'true']);
  const child = Bun.spawn(argv(['node-a']), {
    env: { ...environment(tunnel), TERM: 'xterm' },
    terminal: {
      cols: 101,
      data: (_, chunk) => {
        screen += decoder.decode(chunk, { stream: true });
      },
      rows: 31,
    },
  });
  const type = (text: string) => child.terminal?.write(text);
  type('echo user-$(id -un); stty size; sleep 60\n');
  await shown(/user-dev\s+31 101/u);
  await Bun.sleep(500);
  type('\u0003');
  await Bun.sleep(500);
  type('echo after-$((40+2)); exit 5\n');
  await shown(/after-42/u);
  expect(await child.exited).toBe(5);

  // Ctrl-C during a command ends it here. A connection that dies says so.
  const interrupted = Bun.spawn(argv(['node-a', '--', 'echo started; sleep 20']), {
    env: environment(settings.trusting),
    stderr: 'ignore',
    stdin: 'ignore',
    stdout: 'pipe',
  });
  await interrupted.stdout.getReader().read();
  interrupted.kill('SIGINT');
  expect(await interrupted.exited).toBe(130);
  const lost = await ssh(['node-a', '--', 'kill -9 $PPID; sleep 5']);
  expect([lost.code, lost.stderr]).toEqual([255, expect.stringMatching(/closed|lost/u)]);

  const record = join(state, 'sessions.jsonl');
  const lines = readFileSync(record, 'utf8')
    .trimEnd()
    .split('\n')
    .map((line): unknown => JSON.parse(line));
  expect(lines[0]).toMatchObject({
    account: 'dev',
    exitStatus: 0,
    kind: 'command',
    node: 'node-a',
  });
  expect(lines.slice(-3)).toMatchObject([
    { exitStatus: 5, kind: 'session' },
    { exitStatus: 130, kind: 'command' },
    { exitStatus: 255, kind: 'command' },
  ]);
  expect(statSync(record).mode & 0o777).toBe(0o600);
  expect(readFileSync(record, 'utf8')).not.toMatch(/sleep|after|echo/u);
}
