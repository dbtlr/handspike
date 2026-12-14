import { once } from 'node:events';
import { createConnection, createServer } from 'node:net';
import type { Socket } from 'node:net';
import { join } from 'node:path';

import { newCredential } from '@handspike/api/credential.js';
import { openDatabase } from '@handspike/hub/src/database/open.js';
import { hubTrustAnchor } from '@handspike/hub/src/store/trust-anchor.js';
import {
  issueServingCertificate,
  renewalDays,
  servingDays,
} from '@handspike/service/hub-identity.js';
import { serveFreshCertificate } from '@handspike/service/hub-listener.js';
import { runOpenssl } from '@handspike/testing/openssl.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, onTestFinished, test } from 'vite-plus/test';
import { z } from 'zod';

import { askpassEnv, sshArgs, status } from './index.js';
import { proofIdentity, proofNode, serveProof } from './proof-hub.js';

const sampleSchema = z.strictObject({
  cpuUs: z.number().nonnegative(),
  idleMs: z.number().min(31000),
  node: z.literal('node-a'),
  refusals: z.literal(5),
  rssBytes: z.number().positive(),
});

// Count encrypted payload bytes and break the route from outside either endpoint.
async function meter(address: string, port: number) {
  const sockets = new Set<Socket>();
  const relay = createServer((client) => {
    const hub = createConnection(port, '127.0.0.1');
    sockets.add(client);
    function close() {
      sockets.delete(client);
      client.destroy();
      hub.destroy();
    }
    client.on('error', close).on('close', close);
    hub.on('error', close).on('close', close);
    client.pipe(hub).pipe(client);
  });
  relay.listen(0, address);
  await once(relay, 'listening');
  const disconnect = () => {
    for (const socket of sockets) {
      socket.destroy();
    }
  };
  onTestFinished(() => {
    relay.close();
    disconnect();
  });
  const bound = relay.address();
  if (!bound || typeof bound === 'string') {
    throw new Error('No rig address');
  }
  return { disconnect, origin: `https://${address}:${bound.port}`, sockets };
}

for (const kind of ['linux', 'macos'] as const) {
  test.runIf(process.env.HANDSPIKE_CONNECTION_RIG === '1')(
    `encrypted Agent and CLI on ${kind}`,
    async () => {
      const rig = await status({
        stateDir: process.env.HANDSPIKE_RIG_STATE ?? '.scratch/test-rig',
      });
      const machine = rig?.machines.find((m) => m.kind === kind);
      if (!rig || !machine) {
        throw new Error('Start both test machines from the repository root.');
      }
      const folder = makeScratchDirectory('connection');
      const build = join(folder, 'guest');
      const target = kind === 'linux' ? 'bun-linux-arm64' : 'bun-darwin-arm64';
      const compiled = Bun.spawn(
        [
          'bun',
          'build',
          '--compile',
          `--target=${target}`,
          '--outfile',
          build,
          join(import.meta.dirname, 'proof-guest.ts'),
        ],
        { stderr: 'inherit' },
      );
      expect(await compiled.exited).toBe(0);
      const ssh = sshArgs(machine, rig.knownHostsFile);
      const env = { ...process.env, ...askpassEnv(machine) };
      const copy = Bun.spawn(
        [...ssh, 'umask 077; cat > ./connection-proof && chmod 700 ./connection-proof'],
        { env, stdin: Bun.file(build) },
      );
      expect(await copy.exited).toBe(0);

      const address = machine.address.replace(/\.\d+$/u, '.1');
      const settings = {
        agent: newCredential('agent'),
        cli: newCredential('cli'),
        hostname: '127.0.0.1',
        version: '0.0.0',
      };
      // The Hub's identity as a Hub keeps it: the trust anchor in the encrypted store of a real
      // Hub database, read again at every start, and a serving certificate issued from it.
      const clock = { now: new Date() };
      const certificates: string[] = [];
      let hub: ReturnType<typeof serveProof> | undefined;
      const theHub = () => {
        if (hub === undefined) {
          throw new Error('The proof Hub is not serving.');
        }
        return hub;
      };
      async function startHub(port?: number) {
        const database = openDatabase(join(folder, 'hub.db'));
        let anchor;
        try {
          anchor = await hubTrustAnchor(database, runOpenssl);
        } finally {
          database.close();
        }
        const kept = await serveFreshCertificate({
          issue: async () => {
            const serving = await issueServingCertificate({
              anchor,
              names: [address],
              run: runOpenssl,
              workFolder: folder,
            });
            certificates.push(serving.cert);
            return serving;
          },
          listen: (tls, replaced) => {
            const listening = serveProof({ ...settings, port: replaced ?? port ?? 0, tls });
            hub = listening;
            return { port: listening.port, stop: listening.stop };
          },
          now: () => clock.now,
          warn: (message) => {
            throw new Error(message);
          },
        });
        return { anchor, kept };
      }
      let serving = await startHub();
      onTestFinished(() => serving.kept.stop());
      const { anchor } = serving;
      const wire = await meter(address, theHub().port);
      const guest = Bun.spawn([...ssh, 'exec ./connection-proof'], {
        env,
        stderr: 'pipe',
        stdin: 'pipe',
        stdout: 'pipe',
        timeout: 75000,
      });
      onTestFinished(() => {
        if (guest.exitCode === null) {
          guest.kill();
        }
      });
      const { agent, cli, version } = settings;
      await guest.stdin.write(
        `${JSON.stringify({
          agent,
          anchor: anchor.certificate,
          cli,
          origin: wire.origin,
          other: (await proofIdentity(address, folder)).anchor.certificate,
          version,
        })}\n`,
      );
      await guest.stdin.flush();

      async function recover(start: number) {
        await expect
          .poll(() => theHub().connected(proofNode), { interval: 10, timeout: 10000 })
          .toBe(true);
        await theHub().probe(proofNode);
        return Math.round(performance.now() - start);
      }
      await expect.poll(() => theHub().connected(proofNode), { timeout: 12000 }).toBe(true);
      const start = performance.now();
      await theHub().probe(proofNode);
      const firstMs = Number((performance.now() - start).toFixed(2));
      const loss = performance.now();
      wire.disconnect();
      await expect.poll(() => theHub().connected(proofNode)).toBe(false);
      const reconnectMs = await recover(loss);

      // A restarted Hub reads the anchor it kept in its store and issues a new serving
      // certificate from it. The guest holds only the anchor, and reconnects with no new setup.
      const restart = performance.now();
      const { port } = theHub();
      await serving.kept.stop();
      serving = await startHub(port);
      expect(serving.anchor).toEqual(anchor);
      const restartMs = await recover(restart);

      // With less than 30 days left on its certificate, the running Hub issues another and
      // replaces its listener on the same port. The guest reconnects again.
      const renewal = performance.now();
      clock.now = new Date(Date.now() + (servingDays - renewalDays + 1) * 24 * 60 * 60 * 1000);
      expect(await serving.kept.renewIfDue()).toBe(true);
      const renewalMs = await recover(renewal);
      expect(new Set(certificates).size).toBe(3);
      expect(wire.sockets.size).toBe(1);
      const [link] = wire.sockets;
      if (!link) {
        throw new Error('No active link');
      }
      const bytes = () => link.bytesRead + link.bytesWritten;
      const before = bytes();
      await guest.stdin.write('start\n');
      await guest.stdin.flush();
      await Bun.sleep(32000);
      const idleBytes = bytes() - before;
      expect(wire.sockets.has(link)).toBe(true);
      expect(idleBytes).toBeGreaterThan(0);
      await guest.stdin.end();
      const output = await new Response(guest.stdout).text();
      expect(await guest.exited).toBe(0);
      expect((await new Response(guest.stderr).text()).length).toBe(0);
      expect(output.includes(cli) || output.includes(agent)).toBe(false);
      const sample = sampleSchema.parse(JSON.parse(output));
      console.log({ firstMs, idleBytes, kind, reconnectMs, renewalMs, restartMs, ...sample });
    },
    120000,
  );
}
