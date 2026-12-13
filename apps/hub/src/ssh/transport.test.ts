import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { userInfo } from 'node:os';
import { join } from 'node:path';

import type { Channel } from '@handspike/engine/executor/remote/channel.js';
import { UnreadableLineError } from '@handspike/engine/executor/remote/lines.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { processHandle } from '@loomcli/core';
import { beforeEach, describe, expect, test, vi } from 'vite-plus/test';

import type { SshLogin, SshMachine } from './connection.js';
import {
  ElevationRefusedError,
  HostKeyRefusedError,
  LoginRefusedError,
  SudoRefusedError,
  UnsupportedTargetError,
} from './errors.js';
import { accountLayout } from './programs.js';
import type { InstallLayout } from './programs.js';
import { writeStandIns } from './stand-ins.js';
import type { StandIns } from './stand-ins.js';
import { inspectOverSsh, openSshTransport } from './transport.js';
import type { SshHost, SshTransport } from './transport.js';

const offered = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOfferedKeyOfTheStandInMachine0000000000';
const other = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAnotherKeyNobodyOffers00000000000000000';
const password = 'pa$$ \'w"ord` $(id)';

let scratch = '';
let standIns: StandIns;
let layout: InstallLayout;
let build = '';

function host(bin: string): SshHost {
  const handle = processHandle();
  const env = { PATH: `${bin}:/usr/bin:/bin:/usr/sbin:/sbin` };
  return {
    cwd: scratch,
    env,
    spawn: (command, args, options) =>
      handle.spawn(command, args, {
        ...options,
        cwd: options?.cwd ?? scratch,
        env: options?.env ?? env,
      }),
  };
}

function machine(hostKeys: readonly string[] = [offered]): SshMachine {
  return { hostKeys, identity: 'node-a.example.com', port: 2222 };
}

const passwordLogin: SshLogin = { account: 'user', password };

function open(
  login: SshLogin = passwordLogin,
  hostKeys: readonly string[] = [offered],
  folder = 'connection',
): Promise<SshTransport> {
  return openSshTransport(
    host(standIns.bin),
    machine(hostKeys),
    login,
    {
      build: () => build,
      folder: join(scratch, folder),
      knownHostsFile: join(scratch, 'known_hosts'),
      version: '1.2.3',
    },
    layout,
  );
}

/** Every line a channel's command writes, until its output ends. */
async function allLines(channel: Channel): Promise<string[]> {
  const lines: string[] = [];
  for await (const line of channel.lines) {
    lines.push(line);
  }
  return lines;
}

/** Runs a command over a session to its end, with these lines as its input. */
async function runSession(
  transport: SshTransport,
  as: Parameters<SshTransport['startSession']>[0],
  words: readonly string[],
  input: readonly string[] = [],
): Promise<string[]> {
  const channel = await transport.startSession(as, { command: () => words });
  for (const line of input) {
    channel.send(line);
  }
  channel.end();
  return allLines(channel);
}

function setUp(settings: { passwordlessSudo?: boolean } = {}): void {
  scratch = makeScratchDirectory('ssh-transport');
  standIns = writeStandIns(
    join(scratch, 'stand-ins'),
    {
      offeredKeys: [offered],
      password,
      ...settings,
    },
    process.execPath,
  );
  const { uid, gid } = userInfo();
  layout = {
    folder: () => join(scratch, 'far', 'libexec', 'handspike'),
    mode: 0o755,
    name: 'handspike-agent',
    owner: { gid, uid },
  };
  build = join(scratch, 'build');
  writeFileSync(build, '#!/bin/sh\necho build one\n');
}

describe('a password login', () => {
  beforeEach(() => {
    setUp();
  });

  test('a session starts in /, which every account it acts as may enter', async () => {
    const transport = await open();
    try {
      expect(await runSession(transport, 'login', ['/bin/sh', '-c', 'pwd -P'])).toEqual(['/']);
      expect(await runSession(transport, 'root', ['/bin/sh', '-c', 'pwd -P'])).toEqual(['/']);
    } finally {
      await transport.close();
    }
  });

  test("a session's umask is the login's with group and others' write taken away, as sudo gives root's", async () => {
    standIns = writeStandIns(
      join(scratch, 'stand-ins'),
      { offeredKeys: [offered], password, umask: 0o002 },
      process.execPath,
    );
    const transport = await open();
    try {
      expect(await runSession(transport, 'login', ['/bin/sh', '-c', 'umask'])).toEqual(['0022']);
      expect(await runSession(transport, 'root', ['/bin/sh', '-c', 'umask'])).toEqual(['0022']);
    } finally {
      await transport.close();
    }
  });

  test('a session keeps a umask stricter than 0022', async () => {
    standIns = writeStandIns(
      join(scratch, 'stand-ins'),
      { offeredKeys: [offered], password, umask: 0o077 },
      process.execPath,
    );
    const transport = await open();
    try {
      expect(await runSession(transport, 'login', ['/bin/sh', '-c', 'umask'])).toEqual(['0077']);
    } finally {
      await transport.close();
    }
  });

  test('a quoted command reaches the far program as the very words it was given', async () => {
    const words = ['two words', "it's", '"double"', '$HOME `id` $(id)', 'a\nb', '', '\\', '*'];
    const transport = await open();
    try {
      const script = String.raw`for word in "$@"; do printf '[%s]\n' "$(printf '%s' "$word" | base64 | tr -d '\n')"; done`;
      const lines = await runSession(transport, 'login', ['/bin/sh', '-c', script, 'sh', ...words]);
      expect(lines.map((line) => Buffer.from(line.slice(1, -1), 'base64').toString())).toEqual(
        words,
      );
    } finally {
      await transport.close();
    }
  });

  test('the password is in no argument or environment of ssh, the askpass, or sudo, nor in the folder', async () => {
    const transport = await open();
    try {
      const folder = join(scratch, 'connection');
      for (const entry of readdirSync(folder)) {
        const path = join(folder, entry);
        if (statSync(path).isFile()) {
          expect(readFileSync(path, 'utf8')).not.toContain(password);
        }
      }
      await runSession(transport, 'root', ['true']);
      await runSession(transport, { account: 'other' }, ['true']);
    } finally {
      await transport.close();
    }
    const records = standIns.records();
    expect(new Set(records.map((record) => record.program))).toEqual(
      new Set(['askpass', 'ssh', 'sudo']),
    );
    for (const record of records) {
      expect(record.argv.join('\n')).not.toContain(password);
      expect(Object.values(record.env).join('\n')).not.toContain(password);
    }
  });

  test('sudo reads the password line, and the command reads the rest of its input unchanged', async () => {
    const transport = await open();
    try {
      const echo = [
        '/bin/sh',
        '-c',
        String.raw`while IFS= read -r line; do printf "%s\n" "$line"; done`,
      ];
      expect(await runSession(transport, 'root', echo, ['{"id":1}', 'second'])).toEqual([
        '{"id":1}',
        'second',
      ]);
      expect(await runSession(transport, { account: 'other' }, echo, ['third'])).toEqual(['third']);
    } finally {
      await transport.close();
    }
  });

  test('a line that is not UTF-8 fails the channel rather than reaching it changed', async () => {
    const transport = await open();
    try {
      const lines = runSession(transport, 'login', [
        '/bin/sh',
        '-c',
        String.raw`printf 'ok\n\377\n'`,
      ]);
      await expect(lines).rejects.toBeInstanceOf(UnreadableLineError);
    } finally {
      await transport.close();
    }
  });

  test('a session streams both ways: each line is answered before the next is sent', async () => {
    const transport = await open();
    try {
      const channel = await transport.startSession('root', {
        command: () => ['/bin/sh', '-c', 'while IFS= read -r line; do echo "got $line"; done'],
      });
      const lines = channel.lines[Symbol.asyncIterator]();
      channel.send('one');
      expect((await lines.next()).value).toBe('got one');
      channel.send('two');
      expect((await lines.next()).value).toBe('got two');
      channel.end();
      expect((await lines.next()).done).toBe(true);
    } finally {
      await transport.close();
    }
  });

  test('a refused password is LoginRefusedError, and leaves no pin and no folder', async () => {
    const refused = open({ account: 'user', password: 'wrong' });
    await expect(refused).rejects.toBeInstanceOf(LoginRefusedError);
    await expect(refused).rejects.not.toThrow(password);
    expect(existsSync(join(scratch, 'known_hosts'))).toBe(false);
    expect(existsSync(join(scratch, 'connection'))).toBe(false);
  });
});

describe('host keys', () => {
  beforeEach(() => {
    setUp();
  });

  test('a first contact that passes pins the declared keys', async () => {
    const transport = await open(passwordLogin, [offered]);
    await transport.close();
    expect(readFileSync(join(scratch, 'known_hosts'), 'utf8')).toBe(
      `[node-a.example.com]:2222 ${offered}\n`,
    );
    expect(existsSync(join(scratch, 'connection'))).toBe(false);
  });

  test('a first contact the machine fails is HostKeyRefusedError, offers no credential, and pins nothing', async () => {
    await expect(open(passwordLogin, [other])).rejects.toBeInstanceOf(HostKeyRefusedError);
    expect(existsSync(join(scratch, 'known_hosts'))).toBe(false);
    expect(standIns.records().map((record) => record.program)).toEqual(['ssh']);
  });

  test('declared keys that differ from the pin stop before ssh runs at all', async () => {
    writeFileSync(join(scratch, 'known_hosts'), `[node-a.example.com]:2222 ${offered}\n`);
    await expect(open(passwordLogin, [other])).rejects.toBeInstanceOf(HostKeyRefusedError);
    expect(standIns.records()).toEqual([]);
    expect(readFileSync(join(scratch, 'known_hosts'), 'utf8')).toBe(
      `[node-a.example.com]:2222 ${offered}\n`,
    );
  });

  test('a pin that matches the declaration is trusted as it is, and the file is unchanged', async () => {
    const pinned = `node-b ${other}\n[node-a.example.com]:2222 ${offered}\n`;
    writeFileSync(join(scratch, 'known_hosts'), pinned);
    const transport = await open(passwordLogin, [offered]);
    await transport.close();
    expect(readFileSync(join(scratch, 'known_hosts'), 'utf8')).toBe(pinned);
  });

  test('an identity spelled in upper case has the pin of its lower-case spelling', async () => {
    const pinned = `[node-a.example.com]:2222 ${offered}\n`;
    writeFileSync(join(scratch, 'known_hosts'), pinned);
    const refused = openSshTransport(
      host(standIns.bin),
      { hostKeys: [offered, other], identity: 'NODE-A.example.com', port: 2222 },
      passwordLogin,
      {
        build: () => build,
        folder: join(scratch, 'connection'),
        knownHostsFile: join(scratch, 'known_hosts'),
        version: '1.2.3',
      },
      layout,
    );
    await expect(refused).rejects.toBeInstanceOf(HostKeyRefusedError);
    expect(standIns.records()).toEqual([]);
    expect(readFileSync(join(scratch, 'known_hosts'), 'utf8')).toBe(pinned);
  });

  test('a pinned machine that offers another key is refused before the credential', async () => {
    writeFileSync(join(scratch, 'known_hosts'), `[node-a.example.com]:2222 ${other}\n`);
    await expect(open(passwordLogin, [other])).rejects.toBeInstanceOf(HostKeyRefusedError);
    expect(standIns.records().map((record) => record.program)).toEqual(['ssh']);
  });
});

/** How many times a build was sent to root to install. */
function uploads(): number {
  return standIns
    .records()
    .filter(
      (record) =>
        record.program === 'ssh' && record.argv.some((word) => word.includes('cat > "$staged"')),
    ).length;
}

/** The installed copy's path in the test's layout. */
function installed(): string {
  return join(layout.folder('linux', ''), layout.name);
}

describe('the installed copy', () => {
  beforeEach(() => {
    setUp();
  });

  test('is installed with mode 0755 before the first session, and not uploaded again while it matches', async () => {
    const transport = await open();
    try {
      expect(existsSync(installed())).toBe(false);
      await runSession(transport, 'login', ['true']);
      expect(readFileSync(installed(), 'utf8')).toBe('#!/bin/sh\necho build one\n');
      expect(statSync(installed()).mode & 0o7777).toBe(0o755);
      expect(statSync(layout.folder('linux', '')).mode & 0o7777).toBe(0o755);
      await runSession(transport, 'root', ['true']);
      expect(uploads()).toBe(1);
    } finally {
      await transport.close();
    }
  });

  test('is replaced when it differs from the build, and the session starts the installed copy', async () => {
    const transport = await open();
    try {
      await runSession(transport, 'login', ['true']);
      writeFileSync(installed(), '#!/bin/sh\necho changed\n');
      expect(await runSession(transport, 'login', [installed()])).toEqual(['build one']);
      expect(uploads()).toBe(2);
    } finally {
      await transport.close();
    }
  });

  test('the default command is the installed copy with `executor`', async () => {
    writeFileSync(build, '#!/bin/sh\necho "ran $1"\n');
    const transport = await open();
    try {
      const channel = await transport.startSession('login');
      channel.end();
      expect(await allLines(channel)).toEqual(['ran executor']);
    } finally {
      await transport.close();
    }
  });

  test("a relative build path is read from the run's folder", async () => {
    const transport = await openSshTransport(
      host(standIns.bin),
      machine(),
      passwordLogin,
      {
        build: () => 'build',
        folder: join(scratch, 'connection'),
        knownHostsFile: join(scratch, 'known_hosts'),
        version: '1.2.3',
      },
      layout,
    );
    try {
      expect(await runSession(transport, 'login', [installed()])).toEqual(['build one']);
    } finally {
      await transport.close();
    }
  });

  test('a build that throws any value, even undefined, ends the connection and leaves no folder', async () => {
    const opened = openSshTransport(
      host(standIns.bin),
      machine(),
      passwordLogin,
      {
        build: () => {
          throw undefined;
        },
        folder: join(scratch, 'connection'),
        knownHostsFile: join(scratch, 'known_hosts'),
        version: '1.2.3',
      },
      layout,
    );
    await expect(opened).rejects.toBeUndefined();
    expect(existsSync(join(scratch, 'connection'))).toBe(false);
  });

  test('a machine the Hub has no build for is UnsupportedTargetError, and leaves no folder', async () => {
    const refused = openSshTransport(
      host(standIns.bin),
      machine(),
      passwordLogin,
      {
        build: () => undefined,
        folder: join(scratch, 'connection'),
        knownHostsFile: join(scratch, 'known_hosts'),
        version: '1.2.3',
      },
      layout,
    );
    await expect(refused).rejects.toBeInstanceOf(UnsupportedTargetError);
    expect(existsSync(join(scratch, 'connection'))).toBe(false);
  });
});

describe("a copy in the login account's own state", () => {
  let home = '';
  beforeEach(() => {
    setUp();
    home = join(scratch, 'home');
    mkdirSync(home, { mode: 0o755 });
    standIns = writeStandIns(
      join(scratch, 'stand-ins'),
      { home, offeredKeys: [offered], password },
      process.execPath,
    );
    layout = accountLayout;
  });

  const ownCopy = (): string =>
    join(home, '.local', 'state', 'handspike-executor', 'handspike-agent');

  test('is installed by the login account without sudo, at mode 0700, apart from any other copy', async () => {
    const transport = await open();
    try {
      expect(transport.installed).toBe(ownCopy());
      expect(await runSession(transport, 'login', [ownCopy()])).toEqual(['build one']);
      expect(statSync(ownCopy()).mode & 0o7777).toBe(0o700);
      expect(standIns.records().filter((record) => record.program === 'sudo')).toEqual([]);
    } finally {
      await transport.close();
    }
  });

  test('closes group write on existing state folders made under umask 0002 before installing', async () => {
    const local = join(home, '.local');
    const state = join(local, 'state');
    mkdirSync(state, { recursive: true });
    chmodSync(local, 0o775);
    chmodSync(state, 0o770);
    const transport = await open();
    try {
      expect(await runSession(transport, 'login', [ownCopy()])).toEqual(['build one']);
      expect(statSync(local).mode & 0o777).toBe(0o755);
      expect(statSync(state).mode & 0o777).toBe(0o750);
    } finally {
      await transport.close();
    }
  });

  test('names the allowed owners when refusing a link without changing its target', async () => {
    const target = join(home, 'shared');
    mkdirSync(target);
    chmodSync(target, 0o775);
    symlinkSync(target, join(home, '.local'));
    const transport = await open();
    try {
      await expect(runSession(transport, 'login', [ownCopy()])).rejects.toThrow(
        'root or the login account',
      );
      expect(statSync(target).mode & 0o777).toBe(0o775);
      expect(readdirSync(target)).toEqual([]);
    } finally {
      await transport.close();
    }
  });

  test('is checked against the build before each start, and replaced when it differs', async () => {
    const transport = await open();
    try {
      await runSession(transport, 'login', ['true']);
      writeFileSync(ownCopy(), '#!/bin/sh\necho changed\n', { mode: 0o700 });
      expect(await runSession(transport, 'login', [ownCopy()])).toEqual(['build one']);
      expect(uploads()).toBe(2);
    } finally {
      await transport.close();
    }
  });

  test('never runs as root or another account, and asks sudo nothing', async () => {
    const transport = await open();
    try {
      await expect(runSession(transport, 'root', ['true'])).rejects.toBeInstanceOf(
        ElevationRefusedError,
      );
      await expect(runSession(transport, { account: 'other' }, ['true'])).rejects.toBeInstanceOf(
        ElevationRefusedError,
      );
      expect(await runSession(transport, { account: 'user' }, ['echo', 'as user'])).toEqual([
        'as user',
      ]);
      expect(standIns.records().filter((record) => record.program === 'sudo')).toEqual([]);
    } finally {
      await transport.close();
    }
  });
});

describe('a key login', () => {
  test('acts as root where sudo asks for no password', async () => {
    setUp({ passwordlessSudo: true });
    writeFileSync(join(scratch, 'key'), 'a private key');
    const transport = await open({ account: 'user', keyFile: join(scratch, 'key') });
    try {
      expect(await runSession(transport, 'root', ['echo', 'as root'])).toEqual(['as root']);
      const sudo = standIns.records().filter((record) => record.program === 'sudo');
      expect(sudo.every((record) => record.argv.includes('-n'))).toBe(true);
    } finally {
      await transport.close();
    }
  });

  test('cannot act as root where sudo asks for a password', async () => {
    setUp();
    writeFileSync(join(scratch, 'key'), 'a private key');
    const transport = await open({ account: 'user', keyFile: join(scratch, 'key') });
    try {
      await expect(runSession(transport, 'root', ['true'])).rejects.toBeInstanceOf(
        SudoRefusedError,
      );
    } finally {
      await transport.close();
    }
  });
});

/** Opens a transport with a signal, calling `reading` as it reads the machine's build. */
function openWith(
  signal: AbortSignal,
  reading: () => void = () => undefined,
): Promise<SshTransport> {
  return openSshTransport(
    host(standIns.bin),
    machine(),
    passwordLogin,
    {
      build: () => {
        reading();
        return build;
      },
      folder: join(scratch, 'connection'),
      knownHostsFile: join(scratch, 'known_hosts'),
      signal,
      version: '1.2.3',
    },
    layout,
  );
}

describe('cancelling', () => {
  beforeEach(() => {
    setUp();
  });

  test('while the build target is read rejects, ends the master, and removes the folder', async () => {
    const controller = new AbortController();
    const opened = openWith(controller.signal, () => {
      controller.abort();
    });
    await expect(opened).rejects.toThrow(/cancelled/u);
    expect(existsSync(join(scratch, 'connection'))).toBe(false);
  });

  test('while another Hub process holds the known-hosts lock rejects at once, ends the master, and pins nothing', async () => {
    const knownHosts = join(scratch, 'known_hosts');
    writeFileSync(`${knownHosts}.lock`, '');
    const controller = new AbortController();
    const opened = openWith(controller.signal);
    // The master has logged in once its control socket exists; the pin comes next.
    while (!existsSync(join(scratch, 'connection', 'control'))) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- it waits, then looks again.
      await Bun.sleep(10);
    }
    await Bun.sleep(100);
    controller.abort();
    await expect(opened).rejects.toThrow(/cancelled/u);
    expect(existsSync(join(scratch, 'connection'))).toBe(false);
    expect(existsSync(knownHosts)).toBe(false);
  });

  test('stops listening to the signal once the transport closes', async () => {
    const controller = new AbortController();
    const removed = vi.spyOn(controller.signal, 'removeEventListener');
    const transport = await openWith(controller.signal);
    await transport.close();
    expect(removed).toHaveBeenCalledWith('abort', expect.any(Function));
  });
});

test('close ends every session, ends the master, and removes the folder', async () => {
  setUp();
  const transport = await open();
  const channel = await transport.startSession('login', {
    command: () => ['/bin/sh', '-c', 'cat; echo ended'],
  });
  const lines = allLines(channel);
  await transport.close();
  expect(await lines).toEqual(['ended']);
  expect(existsSync(join(scratch, 'connection'))).toBe(false);
  await expect(transport.startSession('login')).rejects.toThrow(/closed/u);
});

test('cancelling a stalled inspection stops waiting for the session and closes the master', async () => {
  setUp();
  const { bin } = writeStandIns(
    join(scratch, 'stand-ins'),
    {
      offeredKeys: [offered],
      password,
      reply: { code: 0, delayMs: 2500, stdout: '' },
    },
    process.execPath,
  );
  const controller = new AbortController();
  const folder = join(scratch, 'connection');
  const result = inspectOverSsh(
    host(bin),
    machine(),
    passwordLogin,
    {
      folder,
      knownHostsFile: join(scratch, 'known_hosts'),
      signal: controller.signal,
    },
    [],
  );
  while (!existsSync(join(folder, 'waiting'))) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- wait for the inspection to start.
    await Bun.sleep(10);
  }
  const started = Date.now();
  controller.abort();
  await expect(result).rejects.toThrow(/cancelled/u);
  expect(Date.now() - started).toBeLessThan(1500);
  expect(existsSync(folder)).toBe(false);
});

test('an unreadable inspection is reported and the bootstrap connection can still read its target', async () => {
  setUp();
  // Valid target probe, invalid inspection. Both calls get the same scripted answer.
  const { bin } = writeStandIns(
    join(scratch, 'stand-ins'),
    {
      offeredKeys: [offered],
      password,
      reply: { code: 0, stdout: 'Linux\nx86_64\nother\navx2\n' },
    },
    process.execPath,
  );
  const results: unknown[] = [];
  const transport = await openSshTransport(
    host(bin),
    machine(),
    passwordLogin,
    {
      build: () => build,
      folder: join(scratch, 'connection'),
      inspection: {
        needsFacts: [],
        report: (result) => {
          results.push(result);
        },
      },
      knownHostsFile: join(scratch, 'known_hosts'),
      version: '1.2.3',
    },
    layout,
  );
  try {
    expect(results).toEqual([{ error: 'Inspection returned unreadable or incomplete data.' }]);
    expect(transport.target).toBe('linux-x64');
  } finally {
    await transport.close();
  }
});
