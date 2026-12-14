import { once } from 'node:events';
import { mkdirSync } from 'node:fs';
import { createConnection, createServer } from 'node:net';
import type { Socket } from 'node:net';
import { join, resolve } from 'node:path';

import { newPairingCode } from '@handspike/api/pairing.js';
import { openDatabase } from '@handspike/hub/src/database/open.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, onTestFinished, test } from 'vite-plus/test';

import { askpassEnv, sshArgs, status } from './index.js';
import type { Machine } from './index.js';

// The pairing of ADR-0053 on the rig's disposable machines, with the shipped programs: the Hub's
// `serve` and its own commands run on the Mac from the checkout, the Hub over TLS, reachable from
// the guest at the Mac's address on the rig's network through a relay that can cut the link, with
// its certificate naming that address; the Agent and the CLI, compiled for
// the guest, run there as the rig's account over the rig's own SSH login. The Hub's code makes no
// SSH connection, and the guest opens no port to the network: its Agent listens on its loopback.
// Everything the test puts on a guest lives under one folder of the account's home, which the test
// removes before and after, and each program there runs with that folder's own HOME.

const runs = process.env.HANDSPIKE_RIG === '1';
const minute = 60 * 1000;
// The Hub's command line, run from the checkout with Bun.
const hubMain = resolve(import.meta.dirname, '../../../apps/hub/src/main.ts');
// The Hub's check of an Agent connection: every 15 seconds, and a margin.
const nextCheckMs = 18_000;
const workspace = resolve(import.meta.dirname, '../../..');
// The folder on the guest, under the account's home.
const guestFolder = 'handspike-pairing';

/** Quotes `word` for a POSIX shell. */
const shellWord = (word: string): string => `'${word.replaceAll("'", `'\\''`)}'`;

/** The Mac's address on the rig's network, where the guest reaches it: Tart's gateway, `.1`. */
const gatewayOf = (machine: Machine): string =>
  `${machine.address.split('.').slice(0, 3).join('.')}.1`;

/**
 * Compiles `program`, the Agent or the CLI, for the guest's build target with `loom build
 * --release`, as the Hub's rig tests build them, into `folder`.
 */
async function compile(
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
  expect(await built.exited).toBe(0);
  return out;
}

/** Reads `stream` as it comes; `text` answers what arrived so far. */
function readAll(stream: ReadableStream<Uint8Array>) {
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
type GuestResult = { readonly code: number; readonly stdout: string; readonly stderr: string };

/** A program left running on the guest, its standard output and error read as they come. */
type GuestProgram = {
  /** Everything it wrote so far, standard output and error together. */
  readonly output: () => string;
  /** Stops it with `signal`, and answers the exit status the guest's shell saw. */
  readonly stop: (signal?: 'TERM' | 'INT') => Promise<number>;
};

/** The guest's side of the test: its SSH login, and the programs the test runs there. */
function guestOf(machine: Machine, knownHostsFile: string) {
  const ssh = sshArgs(machine, knownHostsFile);
  const env = { ...process.env, ...askpassEnv(machine) };
  // Runs `script` with /bin/sh, whatever the account's login shell is, in the guest folder unless
  // `inFolder` is false.
  const remote = (script: string, inFolder = true): string[] => [
    ...ssh,
    `exec /bin/sh -c ${shellWord(`set -u; ${inFolder ? `cd "$HOME/${guestFolder}" || exit 90; ` : ''}${script}`)}`,
  ];
  const run = async (script: string, stdin?: Blob, inFolder = true): Promise<GuestResult> => {
    const process_ = Bun.spawn(remote(script, inFolder), {
      env,
      stderr: 'pipe',
      stdin: stdin ?? 'ignore',
      stdout: 'pipe',
      timeout: 120_000,
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(process_.stdout).text(),
      new Response(process_.stderr).text(),
      process_.exited,
    ]);
    return { code, stderr, stdout };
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
    onTestFinished(async () => {
      await stop();
    });
    return { output: said.text, stop };
  };
  // The guest folder, made empty, or removed.
  const reset = async () =>
    run(`rm -rf "$HOME/${guestFolder}" && mkdir -m 700 "$HOME/${guestFolder}"`, undefined, false);
  const remove = async () => run(`rm -rf "$HOME/${guestFolder}"`, undefined, false);
  return { leave, remove, reset, run };
}

type Guest = ReturnType<typeof guestOf>;

/** One Agent on the guest: its Node identity, and its own state folder and home in the guest folder. */
type Side = { readonly node: string; readonly name: string };

// The environment and arguments every Agent and CLI command of a side runs with.
const sideEnv = (side: Side): string => `HOME="$PWD/home-${side.name}"`;
const stateOf = (side: Side): string => `"$PWD/state-${side.name}"`;

/** The relay on the Mac that carries the guest's connections to the Hub, and can cut them. */
async function relayTo(address: string, hubPort: () => number) {
  const sockets = new Set<Socket>();
  const relay = createServer((client) => {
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
  const cut = () => {
    for (const socket of sockets) {
      socket.destroy();
    }
  };
  onTestFinished(() => {
    relay.close();
    cut();
  });
  const bound = relay.address();
  if (bound === null || typeof bound === 'string') {
    throw new Error('The relay has no address on the rig network.');
  }
  return { cut, origin: `https://${address}:${bound.port}` };
}

for (const kind of ['linux', 'macos'] as const) {
  test.runIf(runs)(
    `an operator pairs the Agent on the ${kind} guest by approving its pairing request`,
    async () => {
      const rig = await status({
        stateDir: process.env.HANDSPIKE_RIG_STATE ?? '.scratch/test-rig',
      });
      const machine = rig?.machines.find((each) => each.kind === kind);
      if (rig === null || machine === undefined) {
        throw new Error(`Start the rig's ${kind} test machine from the repository root.`);
      }
      const scratch = makeScratchDirectory('pairing-rig');
      const database = join(scratch, 'hub', 'hub.db');
      const fleet = join(scratch, 'fleet');
      mkdirSync(join(fleet, 'fleet', 'hosts'), { recursive: true });
      const address = gatewayOf(machine);

      // The Hub: its `serve`, run from the checkout, on the loopback, its certificate naming the
      // Mac's address on the rig network, where the relay serves the guest.
      let hubPort = 0;
      const startHub = async () => {
        const serving = Bun.spawn(
          [
            'bun',
            hubMain,
            'serve',
            '--listen',
            `127.0.0.1:${hubPort}`,
            '--name',
            address,
            '--database',
            database,
          ],
          { stderr: 'pipe', stdout: 'ignore' },
        );
        const said = readAll(serving.stderr);
        let stopped: Promise<number> | undefined;
        const stop = async (): Promise<number> => {
          stopped ??= (async () => {
            serving.kill('SIGTERM');
            return serving.exited;
          })();
          return stopped;
        };
        onTestFinished(async () => {
          await stop();
        });
        await expect
          .poll(() => said.text(), { timeout: 15_000 })
          .toMatch(/Listening on 127\.0\.0\.1:\d+/u);
        hubPort = Number(/Listening on 127\.0\.0\.1:(\d+)/u.exec(said.text())?.[1]);
        return { stop };
      };
      // One of the Hub's own commands, as an operator runs it on the Hub's machine.
      const hubCommand = async (argv: readonly string[]): Promise<GuestResult> => {
        const command = Bun.spawn(['bun', hubMain, ...argv, '--database', database], {
          stderr: 'pipe',
          stdout: 'pipe',
        });
        const [stdout, stderr, code] = await Promise.all([
          new Response(command.stdout).text(),
          new Response(command.stderr).text(),
          command.exited,
        ]);
        return { code, stderr, stdout };
      };
      const approve = async (node: string, code: string, extra: readonly string[] = []) =>
        hubCommand(['node', 'approve', node, '--code', code, ...extra]);
      const listed = async (node = 'node-a') => {
        const { stdout } = await hubCommand(['node', 'list', '--fleet', fleet]);
        return (JSON.parse(stdout) as { node: string; state: string; lastReportAt: string }[]).find(
          (row) => row.node === node,
        );
      };
      const untilListed = async (state: string, node = 'node-a') => {
        await expect
          .poll(async () => (await listed(node))?.state, { interval: 200, timeout: 30_000 })
          .toBe(state);
      };
      const pendingRequests = async () =>
        JSON.parse((await hubCommand(['node', 'requests'])).stdout) as {
          number: number;
          node: string;
          held: string;
        }[];
      const connections = () => {
        const opened = openDatabase(database);
        try {
          return opened
            .query<{ ready: number; closed: number }, []>(
              `SELECT ready_at IS NOT NULL AS ready, closed_at IS NOT NULL AS closed
               FROM agent_connection WHERE node = 'node-a' ORDER BY opened`,
            )
            .all();
        } finally {
          opened.close();
        }
      };
      const latestReportAt = async () => Date.parse((await listed())?.lastReportAt ?? '');

      let served = await startHub();
      const relay = await relayTo(address, () => hubPort);

      // The guest: a clean folder, with the Agent and the CLI copied in beside each other, as the
      // Agent finds the CLI it reports the version of.
      const guest: Guest = guestOf(machine, rig.knownHostsFile);
      expect((await guest.reset()).code).toBe(0);
      onTestFinished(async () => {
        await guest.remove();
      });
      const builds = join(scratch, 'builds');
      mkdirSync(builds);
      for (const [program, file] of [
        ['agent', 'handspike-agent'],
        ['cli', 'handspike'],
      ] as const) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- one build and copy at a time.
        const built = await compile(program, machine, builds);
        // oxlint-disable-next-line eslint/no-await-in-loop -- as above.
        const copied = await guest.run(
          `umask 077; cat > ${file} && chmod 700 ${file}`,
          Bun.file(built),
        );
        expect(copied.code).toBe(0);
      }

      const sideA: Side = { name: 'a', node: 'node-a' };
      const sideB: Side = { name: 'b', node: 'node-b' };
      const pairArgs = (side: Side, extra = '') =>
        `${sideEnv(side)} ./handspike-agent pair --hub ${relay.origin} --node ${side.node} --state ${stateOf(side)}${extra}`;
      const pairNoWait = async (side: Side) => guest.run(pairArgs(side, ' --no-wait'));
      const pendingCode = async (side: Side): Promise<string> => {
        const asked = await pairNoWait(side);
        expect(asked.code).toBe(0);
        const result = JSON.parse(asked.stdout) as { state: string; code: string };
        expect(result.state).toBe('pending');
        return result.code;
      };
      const startAgent = (side: Side): GuestProgram =>
        guest.leave(
          `${sideEnv(side)} exec ./handspike-agent serve --listen 127.0.0.1:0 --state ${stateOf(side)} --check-in-interval 5`,
        );

      // The Agent asks, the operator approves the code it shows, and pair finishes.
      const firstCode = await pendingCode(sideA);
      expect(await listed()).toMatchObject({ state: 'pending' });
      expect((await approve('node-a', firstCode)).code).toBe(0);
      const finished = await guest.run(pairArgs(sideA));
      expect(finished.code).toBe(0);
      expect(JSON.parse(finished.stdout)).toMatchObject({ node: 'node-a', state: 'paired' });
      expect(await listed()).toMatchObject({ state: 'paired' });

      // The paired Agent reports over TLS and opens its connection, which answers the probe.
      let agentA = startAgent(sideA);
      await untilListed('ready');
      await expect.poll(latestReportAt, { timeout: 30_000 }).toBeGreaterThan(0);

      // The guest's CLI reads its Node's state from the Hub with the credential file pair wrote.
      const state = await guest.run(`${sideEnv(sideA)} ./handspike state`);
      expect(state.code).toBe(0);
      expect(JSON.parse(state.stdout)).toMatchObject({ node: 'node-a' });

      // A link the network drops is opened again, and ready again.
      // The Hub records the new connection only once the Agent has dialed again, so wait for that
      // record before reading whether it is ready: until then the last record is the cut one.
      const before = connections().length;
      relay.cut();
      await expect
        .poll(() => connections().length, { interval: 200, timeout: 60_000 })
        .toBeGreaterThan(before);
      await expect
        .poll(() => connections().at(-1), { interval: 200, timeout: 30_000 })
        .toEqual({ closed: 0, ready: 1 });

      // An unsolicited pairing request for the paired Node, from another state folder: a wrong code
      // approves nothing, the right one is refused without --replace, and an operator refuses it.
      const sideRival: Side = { name: 'rival', node: 'node-a' };
      const rivalCode = await pendingCode(sideRival);
      const wrong = await approve('node-a', newPairingCode());
      expect(wrong.code).toBe(65);
      expect(await pendingRequests()).toMatchObject([{ held: 'pairing', node: 'node-a' }]);
      const unasked = await approve('node-a', rivalCode);
      expect(unasked.code).toBe(65);
      expect(unasked.stderr).toContain('node-a is paired');
      const [rivalRequest] = await pendingRequests();
      expect((await hubCommand(['node', 'refuse', String(rivalRequest?.number)])).code).toBe(0);
      const refused = await guest.run(pairArgs(sideRival));
      expect(refused.code).toBe(75);
      expect(refused.stderr).toContain('An operator refused the pairing request on the Hub');
      expect(await listed()).toMatchObject({ state: 'ready' });

      // A code given a second time approves nothing.
      const duplicate = await approve('node-a', firstCode, ['--replace']);
      expect(duplicate.code).toBe(65);
      expect(duplicate.stderr).toContain('given to the Hub before');
      expect(await listed()).toMatchObject({ state: 'ready' });

      // A pair stopped while it waits is taken up again: after the approval, pair finishes with no
      // new pairing request.
      const waiting = guest.leave(`exec env ${pairArgs(sideB)}`);
      await expect
        .poll(() => waiting.output(), { timeout: 30_000 })
        .toContain('Pairing code for node-b');
      const waitingCode = /Pairing code for node-b: (\S+)\./u.exec(waiting.output())?.[1] ?? '';
      expect(await waiting.stop('INT')).toBe(130);
      expect((await approve('node-b', waitingCode)).code).toBe(0);
      const resumed = await guest.run(pairArgs(sideB));
      expect(resumed.code).toBe(0);
      expect(resumed.stderr).not.toContain('Pairing code');
      expect(await listed('node-b')).toMatchObject({ state: 'paired' });

      // Stopping and starting the Hub, then the Agent, needs no new pairing.
      expect(await served.stop()).toBe(143);
      const hubStoppedAt = Date.now();
      served = await startHub();
      await untilListed('ready');
      await expect.poll(latestReportAt, { timeout: 30_000 }).toBeGreaterThan(hubStoppedAt);
      expect(await agentA.stop()).toBe(143);
      expect(await listed()).toMatchObject({ state: 'reported' });
      const agentStoppedAt = Date.now();
      agentA = startAgent(sideA);
      await untilListed('ready');
      await expect.poll(latestReportAt, { timeout: 30_000 }).toBeGreaterThan(agentStoppedAt);
      expect(await pendingRequests()).toEqual([]);

      // Revocation refuses the Node's credentials at once, and closes its connection by the next
      // check. An expired pairing request is left to the in-process round trip, which can move the
      // Hub's clock (apps/agent/src/actions/pair-round-trip.test.ts).
      expect((await hubCommand(['node', 'revoke', 'node-a'])).code).toBe(0);
      expect(await listed()).toMatchObject({ state: 'revoked' });
      const revokedState = await guest.run(`${sideEnv(sideA)} ./handspike state`);
      expect(revokedState.code).not.toBe(0);
      await expect
        .poll(() => connections().at(-1)?.closed, { interval: 200, timeout: nextCheckMs })
        .toBe(1);
      expect(await agentA.stop()).toBe(143);
    },
    20 * minute,
  );
}
