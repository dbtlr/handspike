import { once } from 'node:events';
import { cpSync, mkdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';

import { planAnswerSchema } from '@handspike/api/requests.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, onTestFinished, test } from 'vite-plus/test';
import { z } from 'zod';

import { askpassEnv, sshArgs, status } from './index.js';
import type { Machine } from './index.js';
import { pairAndServe, uploadPrograms } from './nodes.js';
import { gatewayOf, guestOf, hubMain, hubServing, relayTo, runOnMac } from './shipped.js';
import type { CommandResult, OnEnd } from './shipped.js';
import { codexInstallScript } from './toolchains.js';

// The update of a real Mimir server and its clients as one procedure, with the files of
// fixtures/mimir-update and the shipped programs: the Hub on the Mac, and three Nodes on two guests.
// `node-a` runs the server in Docker on the Debian guest, `node-c` is a client beside it, and
// `node-b` is a client on the macOS guest. The operator's part is done here first: Docker, Codex, the
// server and the clients at the old release, and their Mimir pairing.

const say = (line: string) => {
  console.info(`[mimir update] ${line}`);
};
const success = (result: CommandResult) => {
  expect(result.code, `${result.stderr} ${result.stdout}`).toBe(0);
  return result.stdout;
};
const [from, to] = ['0.33.0', '0.34.0'] as const;
const nodes = [
  { kind: 'linux', name: 'node-a' },
  { kind: 'macos', name: 'node-b' },
  { kind: 'linux', name: 'node-c' },
] as const;
type NodeName = (typeof nodes)[number]['name'];
const clients = ['node-b', 'node-c'] as const;
const port = 64647;
const wait = { interval: 1000, timeout: 180000 };

const compose = `name: mimir
services:
  mimir:
    image: ghcr.io/dbtlr/mimir-host:\${MIMIR_VERSION}
    restart: unless-stopped
    read_only: true
    environment: {MIMIR_DATA_DIR: /data}
    volumes: ["data:/data"]
    ports: ["127.0.0.1:${port}:${port}"]
    healthcheck: {interval: 2s, timeout: 5s, start_period: 10s, retries: 3}
volumes: {data: {}}
`;
/** Runs one statement on the server's store, from inside its container. */
const sql = (statement: string) =>
  `docker compose exec -T mimir bun -e 'const {Database} = require("bun:sqlite"); new Database("/data/store.sqlite").run("${statement}")'`;

/** A port that is free on `address` of the Mac. */
async function freePort(address: string): Promise<number> {
  const server = createServer().listen(0, address);
  await once(server, 'listening');
  const bound = server.address();
  server.close();
  if (bound === null || typeof bound === 'string') {
    throw new Error('The Mac gave no port on the rig network.');
  }
  return bound.port;
}

/** What a client on `version` has, as `client` in the test reads it. */
const holds = (version: string) => ({
  board: 'DEMO',
  mcp: true,
  skills: ['{"state":"current"}'],
  version,
});

const planSchema = z.object({ digest: z.string(), warnings: z.array(z.string()) });
const statusSchema = z.object({
  catchUp: z.array(z.string()),
  rollback: z.object({ state: z.string() }).optional(),
  stages: z.array(z.object({ name: z.string(), state: z.string() })),
  state: z.string(),
});

test.runIf(process.env.HANDSPIKE_RIG === '1')(
  'one procedure updates a Mimir server and its clients, puts the server back when its migration fails, and leaves a client that is away to catch up',
  async () => {
    const rig = await status({ stateDir: process.env.HANDSPIKE_RIG_STATE ?? '.scratch/test-rig' });
    const machineOf = (kind: Machine['kind']) => {
      const machine = rig?.machines.find((m) => m.kind === kind);
      if (!machine) {
        throw new Error('Start the linux and macos guests first');
      }
      return machine;
    };
    const linux = machineOf('linux');
    const macos = machineOf('macos');
    const ends: Parameters<OnEnd>[0][] = [];
    const onEnd: OnEnd = (stop) => {
      ends.push(stop);
    };
    onTestFinished(async () => {
      for (const end of ends.toReversed()) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- stop guest programs before the Hub.
        await end();
      }
    }, 120000);
    const scratch = makeScratchDirectory('mimir-rig');
    const database = join(scratch, 'hub', 'hub.db');
    const checkout = join(scratch, 'fleet');
    cpSync(join(import.meta.dirname, '../fixtures/mimir-update'), checkout, { recursive: true });
    const declare = (version: string) => {
      writeFileSync(
        join(checkout, 'layers/base/variables.yaml'),
        `mimir:\n  version: "${version}"\n`,
      );
    };
    declare(from);

    const guests = nodes.map(({ kind, name }) => {
      const machine = kind === 'linux' ? linux : macos;
      const folder = `handspike-mimir-${name}`;
      return { folder, guest: guestOf(machine, rig!.knownHostsFile, folder, onEnd), machine, name };
    });
    const at = (name: NodeName) => guests.find((g) => g.name === name)!;
    const on = (name: NodeName) => at(name).guest;
    /** Runs `script` as the Node's managed account in its home, with its tools on PATH. */
    const as = (name: NodeName, script: string) =>
      on(name).run(
        `cd home && export HOME="$PWD" PATH="$PWD/.local/bin:/usr/bin:/bin:/usr/sbin:/sbin"; ${script}`,
      );
    const server = (script: string) => as('node-a', `cd mimir && ${script}`);

    // The operator's part.
    for (const { guest } of guests) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- one guest folder at a time.
      success(await guest.reset());
      onEnd(async () => {
        await guest.remove();
      });
      // oxlint-disable-next-line eslint/no-await-in-loop -- as above.
      success(await guest.run('mkdir home'));
    }
    if ((await on('node-a').run('command -v docker && command -v curl')).code !== 0) {
      success(
        await on('node-a').run(
          'sudo -S -p "" sh -c "DEBIAN_FRONTEND=noninteractive apt-get -qq update && DEBIAN_FRONTEND=noninteractive apt-get -qq install -y docker.io docker-compose curl >/dev/null && usermod -aG docker user"',
          Bun.file(linux.passwordFile),
        ),
      );
    }
    success(await as('node-a', `docker pull --quiet ghcr.io/dbtlr/mimir-host:${from}`));
    success(await as('node-a', 'mkdir mimir'));
    success(await server(`cat > compose.yaml <<'Y'\n${compose}Y`));
    success(await server(`echo MIMIR_VERSION=${from} > .env && docker compose down -v`));
    onEnd(async () => {
      await server('docker compose down -v');
    });
    success(await server('docker compose up --detach --wait'));
    const address = gatewayOf(linux);
    // The server listens on its guest's loopback, and one guest cannot reach another. An SSH forward
    // on the Mac's address carries node-b to it.
    const forwarded = await freePort(address);
    const forward = () => {
      const tunnel = Bun.spawn(
        [
          ...sshArgs(linux, rig!.knownHostsFile),
          '-N',
          '-o',
          'ExitOnForwardFailure=yes',
          '-L',
          `${address}:${String(forwarded)}:127.0.0.1:${port}`,
        ],
        { env: { ...process.env, ...askpassEnv(linux) }, stderr: 'ignore', stdin: 'ignore' },
      );
      const stop = async () => {
        tunnel.kill();
        await tunnel.exited;
      };
      onEnd(stop);
      return stop;
    };
    const cutMimir = forward();
    await Promise.all(
      clients.map(async (name) => {
        success(await as(name, codexInstallScript(at(name).machine.kind)));
        success(
          await as(
            name,
            `curl -fsSL https://raw.githubusercontent.com/dbtlr/mimir/v${from}/install.sh | sh -s -- --dir "$HOME/.local/bin" ${from} && mimir skills install`,
          ),
        );
      }),
    );
    const pairClient = async (name: NodeName) => {
      const origin =
        name === 'node-b' ? `http://${address}:${String(forwarded)}` : `http://127.0.0.1:${port}`;
      await expect
        .poll(async () => (await as(name, `curl -sf ${origin}/health`)).code, wait)
        .toBe(0);
      const pairing = on(name).leave(
        `HOME="$PWD/home" home/.local/bin/mimir pair ${origin} --device ${name}`,
      );
      const code = () => /approve ([A-Z0-9]{4}-[A-Z0-9]{4})/u.exec(pairing.output())?.[1];
      await expect.poll(code, wait).toBeDefined();
      success(await server(`docker compose exec -T mimir mimir-host approve ${code()!}`));
      await expect.poll(async () => (await as(name, 'mimir projects -f ids')).code, wait).toBe(0);
    };
    await pairClient('node-b');
    await pairClient('node-c');
    // Mimir 0.33.0 can accept a write right after a pairing's approval and not store it.
    await expect
      .poll(async () => {
        await as('node-c', 'mimir create project Demo --key DEMO -y');
        return (await as('node-b', 'mimir projects -f ids')).stdout.trim();
      }, wait)
      .toBe('DEMO');

    // Handspike's part: the Hub, and an Agent for each Node.
    for (const name of ['node-a', 'node-b'] as const) {
      const programs = join(scratch, name);
      mkdirSync(programs);
      // oxlint-disable-next-line eslint/no-await-in-loop -- one build at a time.
      await uploadPrograms(on(name), at(name).machine, programs);
    }
    success(await on('node-c').run(`cp ../${at('node-a').folder}/handspike-agent .`));
    const hub = (...args: string[]) => runOnMac(['bun', hubMain, ...args, '--database', database]);
    const serving = hubServing(database, address, onEnd);
    await serving.start(['bun', hubMain], ['--fleet', checkout]);
    const relays = new Map<NodeName, Awaited<ReturnType<typeof relayTo>>>();
    for (const { guest, name } of guests) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- one relay and pairing at a time.
      const relay = await relayTo(address, serving.port, onEnd);
      relays.set(name, relay);
      // oxlint-disable-next-line eslint/no-await-in-loop -- as above.
      await pairAndServe(guest, relay.origin, name, (code) =>
        hub('node', 'approve', name, '--code', code),
      );
    }

    /** The plan's warnings but the standing one, that a rollback leaves what the rollout released. */
    const plan = async (...more: string[]) => {
      const { digest, warnings } = planSchema.parse(
        JSON.parse(
          success(await hub('procedure', 'plan', 'update-mimir', '--fleet', checkout, ...more)),
        ),
      );
      return {
        digest,
        warnings: warnings.filter((each) => !each.startsWith('A rollback does not take back')),
      };
    };
    const run = async (...more: string[]) => {
      await expect.poll(async () => (await plan(...more)).warnings, wait).toEqual([]);
      return hub(
        'procedure',
        'run',
        'update-mimir',
        '--digest',
        (await plan(...more)).digest,
        ...more,
      );
    };
    const latest = async () =>
      statusSchema.parse(JSON.parse(success(await hub('procedure', 'status', 'update-mimir'))));
    const pending = async (name: NodeName) => {
      const answer = planAnswerSchema.parse(
        JSON.parse(success(await hub('node', 'plan', name, '--fleet', checkout))),
      );
      if (answer.outcome !== 'planned') {
        throw new Error(`No plan for ${name}: ${JSON.stringify(answer)}`);
      }
      return { held: answer.plan.held.length, run: answer.plan.run.length };
    };
    const health = async () =>
      (await as('node-a', `curl -sf -m 5 http://127.0.0.1:${port}/health`)).stdout;
    const started = async () =>
      success(await server("docker inspect -f '{{.State.StartedAt}}' mimir-mimir-1"));
    /** What a client has: its CLI, its skills, its MCP entry, and the board through its pairing. */
    const client = async (name: NodeName) => ({
      board: success(await as(name, 'mimir projects -f ids')).trim(),
      mcp: (await as(name, 'codex mcp get mimir --json')).stdout.includes(
        '/home/.local/bin/mimir"',
      ),
      skills: [
        ...new Set(
          (await as(name, 'mimir skills status -f jsonl --fields state')).stdout.trim().split('\n'),
        ),
      ],
      version: success(await as(name, 'mimir version')).trim(),
    });
    const expectOld = async () => {
      expect(await health()).toContain(`"version":"${from}"`);
      for (const name of clients) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- one client at a time.
        expect(await client(name)).toEqual(holds(from));
      }
    };
    await expectOld();

    // The first run releases what the clients already have, and stops nothing.
    const before = await started();
    success(await run());
    expect(await started()).toBe(before);
    await expectOld();
    say(`the first run found ${from} everywhere, released it and did not restart the server`);

    // A table that a migration of the new release creates makes that migration fail.
    declare(to);
    for (const name of clients) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- one client at a time.
      await expect.poll(async () => (await pending(name)).held, wait).toBeGreaterThan(0);
      // oxlint-disable-next-line eslint/no-await-in-loop -- as above.
      expect((await pending(name)).run).toBe(0);
    }
    success(await server(sql('CREATE TABLE access_grant (x)')));
    const failed = await run();
    expect(failed.code, failed.stderr).toBe(65);
    expect(failed.stderr).toContain('update-mimir stopped and was rolled back.');
    expect((await latest()).rollback?.state).toBe('completed');
    await expectOld();
    say(`the migration failed, and the server is back on ${from} with its board and its pairings`);

    // A run that stops there leaves a half-migrated store. The next one keeps the copy from before it.
    const copy = `cksum backups/before-${to}/data.tgz`;
    expect((await run('--on-failure', 'stop')).code).toBe(65);
    expect(await health()).toBe('');
    const good = success(await server(copy));
    const logs = await server('docker compose logs --no-log-prefix mimir');
    expect(logs.stdout + logs.stderr).toContain('table access_grant already exists');
    const again = await run();
    expect(again.code, again.stderr).toBe(65);
    expect(again.stderr).toContain('backup: completed, already holds');
    expect(again.stderr).toContain('update-mimir stopped and was rolled back.');
    expect(success(await server(copy.replace(to, `${to}.restored`)))).toBe(
      good.replace(to, `${to}.restored`),
    );
    await expectOld();
    say('a rerun after a stop kept the good copy, and its rollback restored it');

    // With the cause gone and node-b away, the same procedure completes.
    success(await server(sql('DROP TABLE access_grant')));
    relays.get('node-b')!.hold(true);
    await cutMimir();
    await expect
      .poll(async () => (await plan()).warnings.map((each) => each.includes('node-b')), wait)
      .toEqual([true]);
    const ran = await hub('procedure', 'run', 'update-mimir', '--digest', (await plan()).digest);
    success(ran);
    expect(ran.stderr).toContain('Still to catch up: node-b.');
    expect(await health()).toContain(`"version":"${to}"`);
    expect(await client('node-c')).toEqual(holds(to));
    expect((await as('node-b', 'mimir version')).stdout.trim()).toBe(from);
    say(`the server and node-c are on ${to}, and node-b is still to catch up`);

    forward();
    relays.get('node-b')!.hold(false);
    await expect.poll(async () => (await latest()).catchUp, wait).toEqual([]);
    expect(await client('node-b')).toEqual(holds(to));
    say('node-b returned and took the CLI, the skills and the MCP entry with no other command');

    const after = await started();
    for (const name of clients) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- one client at a time.
      await expect.poll(() => pending(name), wait).toEqual({ held: 0, run: 0 });
    }
    success(await run());
    expect(await started()).toBe(after);
    say('nothing is left to plan, and another run did not restart the server');
  },
  1500000,
);
