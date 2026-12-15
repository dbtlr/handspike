import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

import { newPairingCode } from '@handspike/api/pairing.js';
import { openDatabase } from '@handspike/hub/src/database/open.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, onTestFinished, test } from 'vite-plus/test';

import { status } from './index.js';
import { compile, gatewayOf, guestOf, hubMain, hubServing, relayTo, runOnMac } from './shipped.js';
import type { CommandResult, Guest, GuestProgram, OnEnd } from './shipped.js';

// Each stop registered for the running test runs when it finishes.
const onEnd: OnEnd = (stop) => {
  onTestFinished(stop);
};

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
// The Hub's check of an Agent connection: every 15 seconds, and a margin.
const nextCheckMs = 18_000;
// The folder on the guest, under the account's home.
const guestFolder = 'handspike-pairing';

/** One Agent on the guest: its Node identity, and its own state folder and home in the guest folder. */
type Side = { readonly node: string; readonly name: string };

// The environment and arguments every Agent and CLI command of a side runs with.
const sideEnv = (side: Side): string => `HOME="$PWD/home-${side.name}"`;
const stateOf = (side: Side): string => `"$PWD/state-${side.name}"`;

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
      const serving = hubServing(database, address, onEnd);
      const startHub = async () => serving.start(['bun', hubMain]);
      // One of the Hub's own commands, as an operator runs it on the Hub's machine.
      const hubCommand = async (argv: readonly string[]): Promise<CommandResult> =>
        runOnMac(['bun', hubMain, ...argv, '--database', database]);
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
      const relay = await relayTo(address, serving.port, onEnd);

      // The guest: a clean folder, with the Agent and the CLI copied in beside each other, as the
      // Agent finds the CLI it reports the version of.
      const guest: Guest = guestOf(machine, rig.knownHostsFile, guestFolder, onEnd);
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

      // A rebuilt machine has fresh Agent and CLI state but asks for the same Node name.
      // Ordinary approval must leave the original pairing usable.
      const rebuilt: Side = { name: 'rebuilt', node: sideA.node };
      const replacementCode = await pendingCode(rebuilt);
      const ordinary = await approve(rebuilt.node, replacementCode);
      expect(ordinary.code).toBe(65);
      expect(ordinary.stderr).toContain('--replace');
      expect(await listed()).toMatchObject({ pendingRequest: true, state: 'ready' });
      expect((await guest.run(`${sideEnv(sideA)} ./handspike state`)).code).toBe(0);

      const replacement = await approve(rebuilt.node, replacementCode, ['--replace']);
      expect(replacement.code).toBe(0);
      expect(await listed()).toMatchObject({ pendingRequest: false, state: 'paired' });
      const previous = await guest.run(`${sideEnv(sideA)} ./handspike state`);
      expect(previous.code).toBe(77);
      expect(previous.stderr).toContain("does not accept this Node's CLI credential");
      await expect
        .poll(() => connections().at(-1)?.closed, { interval: 200, timeout: nextCheckMs })
        .toBe(1);
      expect(await agentA.stop()).toBe(143);
      const paired = await guest.run(pairArgs(rebuilt, ' --no-wait'));
      expect(paired.code).toBe(0);
      expect((JSON.parse(paired.stdout) as { state: string }).state).toBe('paired');
      const replacementAgent = startAgent(rebuilt);
      await untilListed('ready');
      expect((await guest.run(`${sideEnv(rebuilt)} ./handspike state`)).code).toBe(0);

      // Revocation refuses the Node's credentials at once, and closes its connection by the next
      // check. An expired pairing request is left to the in-process round trip, which can move the
      // Hub's clock (apps/agent/src/actions/pair-round-trip.test.ts).
      expect((await hubCommand(['node', 'revoke', 'node-a'])).code).toBe(0);
      expect(await listed()).toMatchObject({ state: 'revoked' });
      const revokedState = await guest.run(`${sideEnv(rebuilt)} ./handspike state`);
      expect(revokedState.code).not.toBe(0);
      await expect
        .poll(() => connections().at(-1)?.closed, { interval: 200, timeout: nextCheckMs })
        .toBe(1);
      expect(await replacementAgent.stop()).toBe(143);
    },
    20 * minute,
  );
}
