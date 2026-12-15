import { once } from 'node:events';
import { createConnection, createServer } from 'node:net';
import type { Socket } from 'node:net';
import { join, resolve } from 'node:path';

import { askpassEnv, sshArgs } from './index.js';
import type { Machine } from './index.js';

// Test support for the rig tests that run the shipped programs (pairing.rig.test.ts,
// delivery.rig.test.ts): the Hub's `serve` and its own commands on the Mac from the checkout, a
// relay on the Mac that carries the guest's connections to it and can cut them, and the Agent and
// the CLI, compiled for the guest, run there as the rig's account over the rig's own SSH login.
// Everything a test puts on a guest lives under one folder of the account's home.

/** Registers `stop` to run when the test, or the file's tests, end. */
export type OnEnd = (stop: () => Promise<void> | void) => void;

/** The Hub's command line, run from the checkout with Bun. */
export const hubMain = resolve(import.meta.dirname, '../../../apps/hub/src/main.ts');

const workspace = resolve(import.meta.dirname, '../../..');

/** Quotes `word` for a POSIX shell. */
export const shellWord = (word: string): string => `'${word.replaceAll("'", `'\\''`)}'`;

/** The Mac's address on the rig's network, where the guest reaches it: Tart's gateway, `.1`. */
export const gatewayOf = (machine: Machine): string =>
  `${machine.address.split('.').slice(0, 3).join('.')}.1`;

/**
 * Compiles `program`, the Agent or the CLI, for the guest's build target with `loom build
 * --release`, as the Hub's rig tests build them, into `folder`, and answers the file it made.
 */
export async function compile(
  program: 'agent' | 'cli',
  machine: Machine,
  folder: string,
): Promise<string> {
  const target = machine.kind === 'linux' ? 'bun-linux-arm64' : 'bun-darwin-arm64';
  const out = join(folder, `${program}-${machine.kind}`);
  const built = Bun.spawn(
    [
      'bunx',
      'loom',
      'build',
      '--release',
      '--repository',
      'example/handspike',
      '--target',
      target,
      '--out',
      out,
    ],
    {
      cwd: join(workspace, program === 'agent' ? 'apps/agent' : 'apps/handspike'),
      stderr: 'inherit',
      stdout: 'inherit',
    },
  );
  const code = await built.exited;
  if (code !== 0) {
    throw new Error(`The ${program} build for ${target} exited ${String(code)}.`);
  }
  return out;
}

/** Reads `stream` as it comes; `text` answers what arrived so far. */
export function readAll(stream: ReadableStream<Uint8Array>) {
  let text = '';
  const done = (async () => {
    const decoder = new TextDecoder();
    for await (const chunk of stream) {
      text += decoder.decode(chunk, { stream: true });
    }
  })();
  return { done, text: () => text };
}

/** A command run to its end, on the guest or on the Mac. */
export type CommandResult = {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
};

/** Runs `argv` on the Mac to its end, with `stdin` when given. */
export async function runOnMac(argv: readonly string[], stdin?: string): Promise<CommandResult> {
  const command = Bun.spawn([...argv], {
    stderr: 'pipe',
    stdin: stdin === undefined ? 'ignore' : new Blob([stdin]),
    stdout: 'pipe',
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(command.stdout).text(),
    new Response(command.stderr).text(),
    command.exited,
  ]);
  return { code, stderr, stdout };
}

/** A program left running on the guest, its standard output and error read as they come. */
export type GuestProgram = {
  /** Everything it wrote so far, standard output and error together. */
  readonly output: () => string;
  /** Stops it with `signal`, and answers the exit status the guest's shell saw. */
  readonly stop: (signal?: 'TERM' | 'INT') => Promise<number>;
};

/**
 * The guest's side of a test: its SSH login, and the programs the test runs there in `folder`, a
 * folder of the account's home. Each program left running stops at `onEnd`.
 */
export function guestOf(machine: Machine, knownHostsFile: string, folder: string, onEnd: OnEnd) {
  const ssh = sshArgs(machine, knownHostsFile);
  const env = { ...process.env, ...askpassEnv(machine) };
  // Runs `script` with /bin/sh, whatever the account's login shell is, in the guest folder unless
  // `inFolder` is false.
  const remote = (script: string, inFolder = true): string[] => [
    ...ssh,
    `exec /bin/sh -c ${shellWord(`set -u; ${inFolder ? `cd "$HOME/${folder}" || exit 90; ` : ''}${script}`)}`,
  ];
  const spawn = (script: string, stdin?: Blob, inFolder = true) =>
    Bun.spawn(remote(script, inFolder), {
      env,
      stderr: 'pipe',
      stdin: stdin ?? 'ignore',
      stdout: 'pipe',
      timeout: 120_000,
    });
  const run = async (script: string, stdin?: Blob, inFolder = true): Promise<CommandResult> => {
    const process_ = spawn(script, stdin, inFolder);
    const [stdout, stderr, code] = await Promise.all([
      new Response(process_.stdout).text(),
      new Response(process_.stderr).text(),
      process_.exited,
    ]);
    return { code, stderr, stdout };
  };
  /** The bytes of the file at `path` in the guest folder, or null when it cannot be read. */
  const bytes = async (path: string): Promise<Uint8Array | null> => {
    const process_ = spawn(`cat ${shellWord(path)}`);
    const [read, code] = await Promise.all([
      new Response(process_.stdout).bytes(),
      process_.exited,
      new Response(process_.stderr).text(),
    ]);
    return code === 0 ? read : null;
  };
  /**
   * Starts `command` in the background on the guest. The guest's shell waits on the SSH session's
   * input: a line names the signal to stop it with, and the end of the input, when the test stops
   * or fails, stops it with TERM, so nothing the test started outlives it.
   */
  const leave = (command: string): GuestProgram => {
    const process_ = Bun.spawn(
      remote(
        `${command} </dev/null 1>&2 & pid=$!; read -r sig || sig=TERM; kill -"$sig" "$pid" 2>/dev/null; wait "$pid"; echo "exited $?" >&2`,
      ),
      { env, stderr: 'pipe', stdin: 'pipe', stdout: 'ignore' },
    );
    const said = readAll(process_.stderr);
    let stopped: Promise<number> | undefined;
    const stop = async (signal: 'TERM' | 'INT' = 'TERM'): Promise<number> => {
      stopped ??= (async () => {
        await process_.stdin.write(`${signal}\n`);
        await process_.stdin.end();
        await process_.exited;
        await said.done;
        return Number(/exited (\d+)/u.exec(said.text())?.[1] ?? -1);
      })();
      return stopped;
    };
    onEnd(async () => {
      await stop();
    });
    return { output: said.text, stop };
  };
  // The guest folder, made empty, or removed.
  const reset = async () =>
    run(`rm -rf "$HOME/${folder}" && mkdir -m 700 "$HOME/${folder}"`, undefined, false);
  const remove = async () => run(`rm -rf "$HOME/${folder}"`, undefined, false);
  return { bytes, leave, remove, reset, run };
}

export type Guest = ReturnType<typeof guestOf>;

/** The relay on the Mac that carries the guest's connections to the Hub, and can cut them. */
export async function relayTo(address: string, hubPort: () => number, onEnd: OnEnd) {
  const sockets = new Set<Socket>();
  let held = false;
  const relay = createServer((client) => {
    if (held) {
      client.destroy();
      return;
    }
    const toHub = createConnection(hubPort(), '127.0.0.1');
    sockets.add(client);
    const close = () => {
      sockets.delete(client);
      client.destroy();
      toHub.destroy();
    };
    client.on('error', close).on('close', close);
    toHub.on('error', close).on('close', close);
    client.pipe(toHub).pipe(client);
  });
  relay.listen(0, address);
  await once(relay, 'listening');
  /** Cuts every connection the relay carries; the guest may connect again at once. */
  const cut = () => {
    for (const socket of sockets) {
      socket.destroy();
    }
  };
  /**
   * Cuts every connection and refuses each new one while `on`, as a network that lost the Hub, or
   * carries them again once it is false.
   */
  const hold = (on: boolean) => {
    held = on;
    if (on) {
      cut();
    }
  };
  onEnd(() => {
    relay.close();
    cut();
  });
  const bound = relay.address();
  if (bound === null || typeof bound === 'string') {
    throw new Error('The relay has no address on the rig network.');
  }
  return { cut, hold, origin: `https://${address}:${String(bound.port)}` };
}

/**
 * The Hub serving on the Mac's loopback over `database`, its certificate naming `address`, where
 * the relay serves the guest, started with `argv`, the Hub's program, and `more` of serve's
 * options. A start after a stop takes the port of the first, so the relay finds it again.
 */
export function hubServing(database: string, address: string, onEnd: OnEnd) {
  let port = 0;
  let log = '';
  const start = async (argv: readonly string[], more: readonly string[] = []) => {
    const serving = Bun.spawn(
      [
        ...argv,
        'serve',
        '--listen',
        `127.0.0.1:${String(port)}`,
        '--name',
        address,
        '--database',
        database,
        ...more,
      ],
      { stderr: 'pipe', stdout: 'pipe' },
    );
    const said = readAll(serving.stderr);
    const printed = readAll(serving.stdout);
    let stopped: Promise<number> | undefined;
    const stop = async (): Promise<number> => {
      stopped ??= (async () => {
        serving.kill('SIGTERM');
        const code = await serving.exited;
        await Promise.all([said.done, printed.done]);
        log += said.text() + printed.text();
        return code;
      })();
      return stopped;
    };
    onEnd(async () => {
      await stop();
    });
    const deadline = Date.now() + 15_000;
    while (!/Listening on 127\.0\.0\.1:\d+/u.test(said.text())) {
      if (Date.now() > deadline || serving.exitCode !== null) {
        throw new Error(`The Hub did not start serving: ${said.text()}`);
      }
      // oxlint-disable-next-line eslint/no-await-in-loop -- polling the Hub's output.
      await Bun.sleep(100);
    }
    port = Number(/Listening on 127\.0\.0\.1:(\d+)/u.exec(said.text())?.[1]);
    return { output: () => said.text() + printed.text(), stop };
  };
  return {
    /** Everything the Hubs that stopped wrote. */
    log: () => log,
    port: () => port,
    start,
  };
}
