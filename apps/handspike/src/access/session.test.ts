import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { mockProcess } from '@loomcli/testing';
import { beforeEach, expect, test } from 'vite-plus/test';

import { handspike } from '../application.js';

type Program = NonNullable<NonNullable<Parameters<typeof mockProcess>[0]>['programs']>[string];

// What real ssh logs for a login, and for a session that then ended in order.
const loggedIn = 'Authenticated to node-b.example.com ([192.0.2.10]:22) using "publickey".\n';
const authenticated = `${loggedIn}Transferred: sent 3668, received 4016 bytes, in 0.0 seconds\nBytes per second: sent 121513.3, received 133041.8\n`;
const ssh = {
  accounts: { dev: ['hub'], ops: [] } as Record<string, unknown>,
  address: 'node-b.example.com',
  connectAs: 'admin',
  default: 'dev',
};

let hub = '';
let fleet = '';
let tmpdir = '';
let contents: Record<string, unknown> = {};
/** What ssh was called with, and what the Node does with it. */
let calls: string[][] = [];
let log = authenticated;
let answer: Program = () => ({});
/** What ssh says when it is asked whether it knows an option. */
let known: Program = () => ({});
/** Sends a signal to the running command. */
let interrupt: ((signal: 'SIGHUP' | 'SIGINT' | 'SIGTERM') => void) | undefined;

beforeEach(() => {
  const root = makeScratchDirectory('session');
  [hub = '', fleet = '', tmpdir = ''] = ['hub', 'fleet', 'tmp'].map((name) => {
    const path = join(root, name);
    mkdirSync(path, { mode: 0o700 });
    return path;
  });
  writeFileSync(join(hub, 'identity.json'), '{}', { mode: 0o600 });
  contents = { devices: {}, nodes: { 'node-b': { os: 'linux', ssh } }, recipes: {} };
  calls = [];
  log = authenticated;
  answer = () => ({});
  known = () => ({});
});

const valueAfter = (args: readonly string[], option: string) =>
  args[args.indexOf(option) + 1] ?? '';
/** The value ssh takes for a setting, which is the first one its command line gives. */
const setting = (args: readonly string[], name: string) =>
  args.find((value) => value.startsWith(`${name}=`))?.slice(name.length + 1);

async function run(args: string[], stdin = '') {
  writeFileSync(join(fleet, 'fleet.json'), JSON.stringify(contents));
  const mock = mockProcess({
    argv: ['ssh', ...args.slice(0, 1), '--state', hub, '--fleet', fleet, ...args.slice(1)],
    programs: {
      ssh: async (call) => {
        if (call.args.includes('-G')) {
          return await known(call);
        }
        calls.push([...call.args]);
        // Real ssh keeps its log out of the streams when it is told to.
        appendFileSync(valueAfter(call.args, '-E'), log);
        return await answer(call);
      },
    },
    stdin,
    tmpdir,
  });
  interrupt = (signal) => {
    mock.signals.raise(signal);
  };
  const code = await handspike.run({ process: mock });
  return { code, stderr: mock.stderr.text, stdout: mock.stdout.text };
}

const file = () => join(hub, 'sessions.jsonl');
const sessions = (): unknown[] =>
  existsSync(file())
    ? readFileSync(file(), 'utf8')
        .trimEnd()
        .split('\n')
        .map((line): unknown => JSON.parse(line))
    : [];
const refusedBeforeSsh = (result: { code: number }) => {
  expect([1, 2]).toContain(result.code);
  expect(calls).toEqual([]);
  expect(sessions()).toEqual([]);
};

test('a session logs in to the default login at the declared address', async () => {
  expect((await run(['node-b'])).code).toBe(0);
  const [args = []] = calls;
  expect(calls).toHaveLength(1);
  expect(valueAfter(args, '-l')).toBe('dev');
  expect(args.slice(args.indexOf('--'))).toEqual(['--', 'node-b.example.com']);
});

test('a command goes to the Node as given and its streams pass through', async () => {
  answer = async ({ stdin }) => {
    let text = '';
    for await (const chunk of stdin) {
      text += String(chunk);
    }
    return { stderr: 'its error\n', stdout: `heard ${text}` };
  };
  const result = await run(['node-b', '--', 'tail', '-n', '1', '--', 'a file'], 'input');
  expect(calls[0]?.slice(calls[0].indexOf('--') + 2)).toEqual(['tail', '-n', '1', '--', 'a file']);
  expect(result).toEqual({ code: 0, stderr: 'its error\n', stdout: 'heard input' });
});

test.each([0, 1, 2, 125, 126, 127, 130, 254, 255])(
  'the remote status %i comes back with nothing added, and the command runs once',
  async (code) => {
    answer = () => ({ code });
    expect(await run(['node-b', '--', 'true'])).toEqual({ code, stderr: '', stdout: '' });
    expect(calls).toHaveLength(1);
    expect(sessions()).toMatchObject([{ exitStatus: code }]);
  },
);

test('another account is used only when the declaration lists it', async () => {
  expect((await run(['node-b', '--user', 'ops'])).code).toBe(0);
  expect(valueAfter(calls[0] ?? [], '-l')).toBe('ops');
});

test.each(['admin', 'root', 'constructor', 'nobody'])(
  'the account %s is refused, naming the ones that are allowed',
  async (account) => {
    const result = await run(['node-b', '--user', account]);
    refusedBeforeSsh(result);
    expect(result.stderr).toContain(account);
    expect(result.stderr).toContain('dev, ops');
  },
);

test('a mistake elsewhere in the fleet file does not stop a session', async () => {
  contents = {
    devices: 'none',
    nodes: {
      'node-a': 7,
      'node-b': { os: 'plan9', ssh: { ...ssh, accounts: { dev: ['unknown'] } } },
    },
    recipes: null,
  };
  expect((await run(['node-b'])).code).toBe(0);
});

test.each([
  ['an unknown Node', () => ({ nodes: {} }), 'node-b'],
  ['a Node with a name every object has', () => ({ nodes: { x: {} } }), 'node-b'],
  ['a Node without an ssh part', () => ({ nodes: { 'node-b': { os: 'linux' } } }), 'ssh'],
  [
    'an address that ssh could read as an option',
    () => ({ nodes: { 'node-b': { ssh: { ...ssh, address: '-oProxyCommand=x' } } } }),
    'address',
  ],
  [
    'a default login that is not listed',
    () => ({ nodes: { 'node-b': { ssh: { ...ssh, default: 'web' } } } }),
    'default',
  ],
])('%s is refused before any connection', async (_, given, named) => {
  contents = given();
  const result = await run(['node-b']);
  refusedBeforeSsh(result);
  expect(result.stderr).toContain(named);
});

test.each(['constructor', 'Node_B', '-v'])('the name %s is no Node', async (name) => {
  refusedBeforeSsh(await run([name]));
});

test.each([[['']], [['', ' ']]])(
  'an empty command is refused, not run as a shell',
  async (words) => {
    const result = await run(['node-b', '--', ...words]);
    refusedBeforeSsh(result);
    expect(result.stderr).toContain('command');
  },
);

test('a directory that is not a private Hub directory is refused', async () => {
  chmodSync(hub, 0o755);
  refusedBeforeSsh(await run(['node-b']));
  chmodSync(hub, 0o700);
  rmSync(join(hub, 'identity.json'));
  const result = await run(['node-b']);
  refusedBeforeSsh(result);
  expect(result.stderr).toContain('existing Hub');
});

test("the operator's SSH settings cannot weaken trust, lend this machine or replace the work", async () => {
  await run(['node-b']);
  await run(['node-b', '--', 'true']);
  for (const args of calls) {
    const decided = {
      ClearAllForwardings: 'yes',
      ControlMaster: 'no',
      ForkAfterAuthentication: 'no',
      ForwardAgent: 'no',
      ForwardX11: 'no',
      KnownHostsCommand: 'none',
      LogVerbose: 'none',
      NoHostAuthenticationForLocalhost: 'no',
      NoHostAuthenticationForProxyCommand: 'no',
      PermitLocalCommand: 'no',
      RemoteCommand: 'none',
      SessionType: 'default',
      StdinNull: 'no',
      StrictHostKeyChecking: 'yes',
      Tunnel: 'no',
      UpdateHostKeys: 'no',
      VerifyHostKeyDNS: 'no',
    };
    expect(
      Object.fromEntries(Object.keys(decided).map((name) => [name, setting(args, name)])),
    ).toEqual(decided);
    expect(valueAfter(args, '-S')).toBe('none');
  }
  // ssh asks for a terminal for a shell when it has one itself, and never for a command.
  expect(calls.map((args) => setting(args, 'RequestTTY'))).toEqual(['auto', 'no']);
});

test.each([
  [
    'No ED25519 host key is known for node-b.example.com\nHost key verification failed.',
    'known_hosts',
  ],
  ['dev@node-b.example.com: Permission denied (publickey).', 'dev'],
  ['ssh: connect to host node-b.example.com port 22: Connection refused', 'Connection refused'],
  ['kex_exchange_identification: read: Connection reset by peer', 'failed logins'],
  [
    "/x/config line 7: Bad port 'violet'.\r\n/x/config: terminating, 1 bad configuration options\r",
    'SSH said: /x/config line 7\n',
  ],
])('a login that fails with %j says why and exits 255', async (text, named) => {
  log = `${text}\n`;
  answer = () => ({ code: 255 });
  const result = await run(['node-b', '--', 'true']);
  expect(result.code).toBe(255);
  expect(result.stderr).toContain('did not log in');
  expect(result.stderr).toContain(named);
  expect([calls.length, sessions(), readdirSync(tmpdir)]).toEqual([1, [], []]);
});

test('a status that ssh gave without a login is never passed off as a remote one', async () => {
  log = '';
  answer = () => ({ stderr: 'command-line: line 0: Bad configuration option: sessiontype\n' });
  const result = await run(['node-b', '--', 'true']);
  expect(result.code).toBe(255);
  expect(result.stderr).toMatch(/sessiontype\n.*did not log in.*printed above.*8\.7/u);
  expect(sessions()).toEqual([]);
});

test('an ssh that cannot start says so and exits 255', async () => {
  answer = () => {
    throw new Error('no such file');
  };
  const result = await run(['node-b']);
  expect(result.code).toBe(255);
  expect(result.stderr).toContain('ssh');
});

test('an ssh that does not know every option about trust is used without that one', async () => {
  known = () => ({
    code: 255,
    stderr: 'command-line: line 0: Bad configuration option: nohostauthenticationforproxycommand\n',
  });
  expect(await run(['node-b'])).toEqual({ code: 0, stderr: '', stdout: '' });
  expect(calls[0]?.join(' ')).not.toContain('NoHostAuthenticationForProxyCommand');
});

test('no connection is opened when it is unclear what ssh knows about trust', async () => {
  known = () => ({ code: 1 });
  const result = await run(['node-b']);
  refusedBeforeSsh(result);
  expect(result.stderr).toContain('ssh');
});

test('a jump host that is down is not taken for a Node that drops connections', async () => {
  log = 'Connection closed by UNKNOWN port 65535\n';
  answer = () => ({ code: 255 });
  const { stderr } = await run(['node-b']);
  expect(stderr).toContain('Check the address');
  expect(stderr).not.toContain('dropped');
});

test('a machine that has proved nothing cannot pass for a login', async () => {
  log =
    'Received disconnect from 192.0.2.10 port 22:11: bye\nAuthenticated to node-b.example.com\nTransferred: x\nDisconnected from 192.0.2.10 port 22\n';
  answer = () => ({ code: 255 });
  const result = await run(['node-b', '--', 'true']);
  expect(result.code).toBe(255);
  expect(result.stderr).toContain('did not log in');
  expect(sessions()).toEqual([]);
});

test.each([
  ['channel 0: open failed: connect failed: open failed', 'open failed'],
  ['Received disconnect from 192.0.2.10 port 22:2: idle\nDisconnected from 192.0.2.10', 'idle'],
])('ssh failing after the login with %j gives its reason', async (text, named) => {
  log = authenticated.replace('Transferred', `${text}\nTransferred`);
  answer = () => ({ code: 255 });
  const result = await run(['node-b', '--', 'true']);
  expect(result.stderr).toContain('after the login');
  expect(result.stderr).toContain(named);
  expect(sessions()).toMatchObject([{ exitStatus: 255 }]);
});

test('a temporary folder that cannot be used is refused before any connection', async () => {
  rmSync(tmpdir, { recursive: true });
  const result = await run(['node-b', '--', 'true']);
  refusedBeforeSsh(result);
  expect(result.stderr).toContain('Refused, and nothing was sent to node-b');
  expect(result.stderr).toContain('temporary');
});

test('text from the Node cannot act on the terminal through a message', async () => {
  log = 'Connection closed: \u001b]0;title\u0007\u009b2J\n';
  answer = () => ({ code: 255 });
  // eslint-disable-next-line no-control-regex
  expect((await run(['node-b'])).stderr).not.toMatch(/[\u0007\u001b\u0080-\u009f]/u);
});

test('a connection lost after the login gives the reason and is recorded', async () => {
  log = `${loggedIn}Timeout, server node-b.example.com not responding.\n`;
  answer = () => ({ code: 255 });
  const result = await run(['node-b', '--', 'reboot']);
  expect(result.code).toBe(255);
  expect(result.stderr).toContain('not responding');
  expect(result.stderr).not.toContain('did not log in');
  expect(sessions()).toMatchObject([{ exitStatus: 255, kind: 'command' }]);
});

test('an ssh that is stopped on this machine counts as a failure after the login', async () => {
  log = loggedIn;
  answer = () => ({ signal: 'SIGKILL' });
  const result = await run(['node-b', '--', 'true']);
  expect(result.code).toBe(255);
  expect(result.stderr).toContain('after the login');
  expect(result.stderr).not.toContain('SSH said');
});

test('a session that logged in leaves one private line without its command or output', async () => {
  answer = () => ({ code: 3, stdout: 'printed-text' });
  const before = Date.now();
  await run(['node-b', '--user', 'ops', '--', 'echo', 'secret-word']);
  await run(['node-b']);
  const [first, second] = sessions();
  expect(first).toEqual({
    account: 'ops',
    endedAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT.*Z$/u),
    exitStatus: 3,
    kind: 'command',
    node: 'node-b',
    startedAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT.*Z$/u),
  });
  expect(second).toMatchObject({ account: 'dev', kind: 'session' });
  const { endedAt, startedAt } = first as { endedAt: string; startedAt: string };
  expect(Date.parse(startedAt)).toBeGreaterThanOrEqual(before);
  expect(Date.parse(endedAt)).toBeGreaterThanOrEqual(Date.parse(startedAt));
  expect(statSync(file()).mode & 0o777).toBe(0o600);
  expect(readFileSync(file(), 'utf8')).not.toMatch(/secret-word|printed-text/u);
  expect(readdirSync(tmpdir)).toEqual([]);
});

test('a line that cannot be written is a warning and changes nothing else', async () => {
  mkdirSync(file());
  answer = () => ({ code: 7, stdout: 'done' });
  const result = await run(['node-b', '--', 'true']);
  expect([result.code, result.stdout]).toEqual([7, 'done']);
  expect(result.stderr).toContain('sessions.jsonl');
});

test.each([
  ['SIGHUP', 129],
  ['SIGINT', 130],
  ['SIGTERM', 143],
] as const)('a command interrupted by %s exits with %i, as its line says', async (name, code) => {
  log = `${loggedIn}Killed by signal 2.\n`;
  answer = () => {
    interrupt?.(name);
    return { code: 255 };
  };
  expect(await run(['node-b', '--', 'sleep', '9'])).toEqual({ code, stderr: '', stdout: '' });
  expect(sessions()).toMatchObject([{ exitStatus: code }]);
});

test('an interruption before the login leaves no line', async () => {
  log = '';
  answer = () => {
    interrupt?.('SIGINT');
    return { code: 255 };
  };
  expect(await run(['node-b'])).toEqual({ code: 130, stderr: '', stdout: '' });
  expect(sessions()).toEqual([]);
});

test('help for the command opens nothing', async () => {
  const result = await run(['node-b', '--help']);
  expect([result.code, calls]).toEqual([0, []]);
  expect(result.stdout).toContain('--user');
});

const request = (id: number, method: string, params: object) =>
  `${JSON.stringify({ id, jsonrpc: '2.0', method, params })}\n`;

test('sessions are not offered over MCP', async () => {
  const mock = mockProcess({
    argv: ['mcp'],
    stdin:
      request(1, 'initialize', {
        capabilities: {},
        clientInfo: { name: 'test', version: '1' },
        protocolVersion: '2025-06-18',
      }) +
      request(2, 'tools/list', {}) +
      request(3, 'tools/call', { arguments: { node: 'node-b' }, name: 'ssh' }),
  });
  await handspike.run({ process: mock });
  expect(mock.stdout.text).toContain('"inventory"');
  expect(mock.stdout.text).not.toContain('"ssh"');
});
