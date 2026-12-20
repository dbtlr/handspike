import { cpSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { nodeIdentitySchema } from '@handspike/api/identity.js';
import { planAnswerSchema, runRecordSchema, stateAnswerSchema } from '@handspike/api/requests.js';
import { occurrenceSchema } from '@handspike/engine/jobs/schema.js';
import { accessRoute } from '@handspike/hub/src/database/access-routes.js';
import { networkHold } from '@handspike/hub/src/database/network-hold.js';
import { openExistingDatabase } from '@handspike/hub/src/database/open.js';
import { runStore } from '@handspike/hub/src/database/runs.js';
import { sshRoutes } from '@handspike/hub/src/database/ssh-routes.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, onTestFinished, test } from 'vite-plus/test';
import { z } from 'zod';

import { status } from './index.js';
import type { Machine } from './index.js';
import { compile, gatewayOf, guestOf, hubMain, hubServing, relayTo, shellWord } from './shipped.js';
import type { CommandResult, Guest, OnEnd } from './shipped.js';
import { askpassPath, passwordPath, writeCredential } from './state.js';

const node = nodeIdentitySchema.parse('node-a');
const account = 'hspilot';
const fixtures = join(import.meta.dirname, '../fixtures');
const wait = { interval: 1500, timeout: 150000 };
const web = 'scripts.step:pilot.web';
const runtimeInstall = 'packages.item:mise:node';
const miseSetup = 'scripts.step:packages.mise';
const register = 'scripts.step:register';
const release = 'files.file:~/pilot/version';
const endpoint = 'http://127.0.0.1:18080';
const installed = 'v24.11.1';

function success(result: CommandResult) {
  expect(result.code, result.stderr).toBe(0);
  return result.stdout;
}

// Only the rig operator sets up and removes the account. The managed account
// has its own disposable login for test observations. The Hub receives neither login.
async function prepare(machine: Machine, knownHosts: string, scratch: string, onEnd: OnEnd) {
  const folder = 'handspike-pilot';
  const operator = guestOf(machine, knownHosts, folder, onEnd);
  const root = async (body: string, input = '') =>
    success(
      await operator.run(
        `sudo -k -S -p '' /bin/sh -ec ${shellWord(body)}`,
        new Blob([await Bun.file(machine.passwordFile).text(), input]),
        false,
      ),
    );
  const password = crypto.randomUUID();
  writeCredential(scratch, account, password);
  await root(`! id hspilot >/dev/null 2>&1 || exit 1
    test ! -e /home/hspilot
    useradd -m -U -s /bin/bash hspilot`);
  onEnd(async () => {
    await root(`loginctl disable-linger hspilot
      loginctl terminate-user hspilot || true
      for attempt in $(seq 1 20); do
        pgrep -u hspilot >/dev/null || break
        sleep 1
      done
      userdel --remove hspilot`);
  });
  await root('chpasswd && loginctl enable-linger hspilot', `${account}:${password}\n`);
  const guest = guestOf(
    {
      ...machine,
      askpassFile: askpassPath(scratch, account),
      passwordFile: passwordPath(scratch, account),
      user: account,
    },
    knownHosts,
    folder,
    onEnd,
  );
  success(
    await guest.run(
      `set -e
    test "$(id -un)" = hspilot
    case " $(id -Gn) " in *" sudo "*) exit 1;; esac
    test "$(loginctl show-user hspilot -p Linger --value)" = yes
    systemctl --user show --property=Version
    mkdir -m 700 handspike-pilot pilot
    echo original > pilot/sample`,
      undefined,
      false,
    ),
  );
  for (const [program, binary] of [
    ['agent', 'handspike-agent'],
    ['cli', 'handspike'],
  ] as const) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- build and upload one binary at a time.
    const file = await compile(program, machine, scratch);
    // oxlint-disable-next-line eslint/no-await-in-loop -- upload before building the next binary.
    success(await guest.run(`umask 077; cat > ${binary} && chmod 700 ${binary}`, Bun.file(file)));
  }
  success(await guest.run('cat > monitor.mjs', Bun.file(join(fixtures, 'monitor.mjs'))));
  return guest;
}

function history(database: string) {
  const db = openExistingDatabase(database);
  try {
    expect(accessRoute(db, node)).toBeUndefined();
    expect(sshRoutes(db).get(node)).toBeUndefined();
    expect(networkHold(db, node)).toBeNull();
    return runStore(db).list(node);
  } finally {
    db.close();
  }
}

const applied = z.object({ outcome: z.literal('ended'), run: runRecordSchema });

function operatorCommands(database: string, checkout: string, onEnd: OnEnd) {
  // An apply follows the run, including across the deliberate interruption.
  const stop = new AbortController();
  onEnd(() => stop.abort());
  const hub = async (...args: string[]) => {
    const command = Bun.spawn(['bun', hubMain, 'node', ...args, '--database', database], {
      signal: stop.signal,
      stderr: 'pipe',
      stdout: 'pipe',
      timeout: 300000,
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(command.stdout).text(),
      new Response(command.stderr).text(),
      command.exited,
    ]);
    return { code, stderr, stdout };
  };
  const list = async () => JSON.parse(success(await hub('list', '--fleet', checkout))) as unknown;
  const apply = () => hub('apply', node, '--yes');
  async function planFor(...ids: string[]) {
    await expect
      .poll(async () => {
        const answer = planAnswerSchema.parse(
          JSON.parse((await hub('plan', node, '--fleet', checkout)).stdout),
        );
        if (answer.outcome === 'refused') {
          return answer.refusal;
        }
        const { cannotApply, held, recovery, run } = answer.plan;
        return {
          behind: answer.behind,
          cannotApply,
          held,
          operations: run.map(({ operation }) => operation.id).toSorted(),
          recovery,
          unexpected: run.filter(({ needsSudo, operation }) => needsSudo || operation.network),
        };
      }, wait)
      .toEqual({
        behind: null,
        cannotApply: [],
        held: [],
        operations: ids.toSorted(),
        recovery: undefined,
        unexpected: [],
      });
  }
  async function settled() {
    await expect.poll(list, wait).toMatchObject([{ behind: false, node, state: 'ready' }]);
    await planFor();
  }
  return { apply, hub, list, planFor, settled };
}

function completed(result: CommandResult) {
  expect(result.code, result.stderr + result.stdout).toBe(0);
  const { run } = applied.parse(JSON.parse(result.stdout));
  expect(run.outcome).toBe('accepted');
  expect(run.endedAt).toBeDefined();
  expect(run.operations.filter((op) => op.status !== 'completed')).toEqual([]);
  return run;
}

async function observe(guest: Guest, version: string, starts: string[], registered: boolean) {
  const info = z
    .object({ pid: z.int().positive(), runtime: z.string(), uid: z.int().positive() })
    .parse(JSON.parse(success(await guest.run(`curl -fsS --max-time 3 ${endpoint}/info`))));
  expect(info.runtime).toBe(installed);
  const pid = String(info.pid);
  const actual = success(
    await guest.run(`set -e
    test "$(id -u)" = ${String(info.uid)}
    test "$(stat -c %U /proc/${pid})" = hspilot
    grep -q '/pilot.service$' /proc/${pid}/cgroup
    test "$(readlink -f /proc/${pid}/exe)" = "$(MISE_OFFLINE=1 "$HOME/.local/bin/mise" which node)"
    curl -fsS --max-time 3 ${endpoint}`),
  );
  expect(actual).toBe(version);
  expect(success(await guest.run('cat "$HOME/pilot/starts"'))).toBe(`${starts.join('\n')}\n`);
  expect(success(await guest.run('cat registrations'))).toBe(registered ? `${endpoint}\n` : '');
  return info.pid;
}

async function restore(guest: Guest, name: 'original' | 'offline') {
  // Only the timer writes the archive. Restore outside the source folder.
  await expect
    .poll(async () => {
      const result = await guest.run(`set -e
      mkdir -p restore-${name}
      tar -xf "$HOME/pilot/backup.tar" -C restore-${name} sample
      cmp "$HOME/pilot/sample" restore-${name}/sample
      test "$(stat -c %U "$HOME/pilot/backup.tar")" = hspilot
      cat restore-${name}/sample`);
      return result.code === 0 ? result.stdout : result.stderr;
    }, wait)
    .toBe(`${name}\n`);
}

// Read the Agent's durable result while the Hub is unreachable. The next operation
// cannot start until its own working entry reaches the Hub.
const localResult = `
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync('state/log/agent.db', { readOnly: true });
const rows = db.prepare("SELECT payload FROM log_entry WHERE kind = 'operation' ORDER BY sequence").all();
console.log(JSON.stringify(rows.map(row => JSON.parse(row.payload))
  .filter(entry => entry.run === process.argv[1] && entry.operation === 'scripts.step:pilot.web')
  .map(entry => entry.status)));
db.close();
`;

test.runIf(process.env.HANDSPIKE_RIG === '1')(
  'Debian user service and backup converge across missed delivery and lost confirmation',
  async () => {
    const rig = await status({ stateDir: process.env.HANDSPIKE_RIG_STATE ?? '.scratch/test-rig' });
    const machine = rig?.machines.find((m) => m.kind === 'linux');
    if (!rig || !machine) {
      throw new Error('Start a fresh disposable Debian guest first.');
    }
    const scratch = makeScratchDirectory('sp');
    const database = join(scratch, 'hub.db');
    const checkout = join(scratch, 'fleet');
    cpSync(join(fixtures, 'server-pilot'), checkout, { recursive: true });
    const host = join(checkout, 'fleet/hosts/node-a.yaml');
    const base = readFileSync(host, 'utf8');
    const tags = (value: string) => writeFileSync(host, `${base}tags: [${value}]\n`);
    const version = (value: string) =>
      writeFileSync(join(checkout, 'layers/base/variables.yaml'), `release: ${value}\n`);
    const ends: Parameters<OnEnd>[0][] = [];
    const onEnd: OnEnd = (end) => {
      ends.push(end);
    };
    // Keep cleanup errors separate from the assertion that ended the test.
    onTestFinished(async () => {
      const failures: unknown[] = [];
      for (const end of ends.toReversed()) {
        try {
          // oxlint-disable-next-line eslint/no-await-in-loop -- close the relay before stopping its Hub.
          await end();
        } catch (error) {
          failures.push(error);
        }
      }
      if (failures.length) {
        throw new AggregateError(failures, 'Server pilot cleanup failed.');
      }
    }, 180000);
    const guest = await prepare(machine, rig.knownHostsFile, scratch, onEnd);
    const run = async (command: string) => success(await guest.run(command));
    const address = gatewayOf(machine);
    const serving = hubServing(database, address, onEnd);
    await serving.start(['bun', hubMain], ['--fleet', checkout]);
    const relay = await relayTo(address, serving.port, onEnd);
    const { hub, list, apply, planFor, settled } = operatorCommands(database, checkout, onEnd);
    const pair = `./handspike-agent pair --node node-a --hub ${shellWord(relay.origin)} --state "$PWD/state"`;
    const request = z
      .object({ code: z.string(), state: z.literal('pending') })
      .parse(JSON.parse(await run(`${pair} --no-wait`)));
    expect(await list()).toMatchObject([{ node, pendingRequest: true, state: 'pending' }]);
    success(await hub('approve', node, '--code', request.code));
    expect(JSON.parse(await run(pair))).toMatchObject({ node, state: 'paired' });
    await run(
      `systemd-run --user --unit=pilot-agent --working-directory="$PWD" "$PWD/handspike-agent" serve --listen 127.0.0.1:0 --state "$PWD/state" --check-in-interval 10`,
    );
    await expect.poll(list, wait).toMatchObject([{ node, state: 'ready' }]);
    // One plan and one apply. The service step takes a reference to the runtime recipe, so it
    // waits for the mise install although the planner runs scripts before packages.
    tags('web');
    await planFor(
      'files.file:~/.config/systemd/user/pilot.service',
      'files.file:~/pilot/server.mjs',
      release,
      miseSetup,
      runtimeInstall,
      'jobs.schedule:backup',
      web,
    );
    expect(JSON.parse(success(await hub('inventory', node)))).toMatchObject({
      inventory: {
        account,
        facts: { 'program:curl': { status: 'yes' }, 'program:systemctl': { status: 'yes' } },
      },
    });
    const setup = completed(await apply());
    const waits = (id: string) => setup.operations.find((op) => op.id === id)?.requires;
    expect(waits(runtimeInstall)).toContain(miseSetup);
    expect(waits(web)).toEqual([runtimeInstall]);
    await settled();
    const state = stateAnswerSchema.parse(JSON.parse(await run('./handspike state --format json')));
    expect(state.packages?.mise?.rows).toContainEqual(
      expect.objectContaining({ installedByHandspike: true, name: 'node', versions: ['24.11.1'] }),
    );
    const runtime = 'MISE_AUTO_INSTALL=0 MISE_OFFLINE=1 "$HOME/.local/bin/mise" exec -- node';
    expect((await run(`${runtime} --version`)).trim()).toBe(installed);
    const monitor = async () => {
      await run(
        `systemd-run --user --collect --unit=pilot-monitor --working-directory="$PWD" "$(MISE_OFFLINE=1 "$HOME/.local/bin/mise" which node)" "$PWD/monitor.mjs" 18081`,
      );
      await expect
        .poll(
          async () =>
            (await guest.run('curl -fsS --max-time 2 http://127.0.0.1:18081/services/pilot')).code,
          wait,
        )
        .toBe(0);
    };
    await monitor();
    const initial = await observe(guest, 'v1', ['v1'], false);
    await restore(guest, 'original');
    const schedule = async () => {
      const jobs = JSON.parse(success(await hub('jobs', node)));
      expect(jobs).toMatchObject([
        {
          enabled: true,
          name: 'backup',
          registered: true,
          schedule: { everyMinutes: 1 },
          system: false,
        },
      ]);
      const [{ installation }] = z.tuple([z.object({ installation: z.uuid() })]).parse(jobs);
      const timer = `dev.handspike.job.backup.${installation}.timer`;
      const invocation = await run(
        `systemctl --user is-active --quiet ${timer} && systemctl --user show ${timer} --property=InvocationID --value`,
      );
      expect(invocation.trim()).toMatch(/^[0-9a-f]{32}$/u);
      return { installation, invocation };
    };
    const scheduled = await schedule();
    const repeat = async (registered: boolean) => {
      await settled();
      const count = history(database).length;
      expect(JSON.parse(success(await apply()))).toMatchObject({
        behind: null,
        outcome: 'nothing-to-do',
      });
      expect(history(database)).toHaveLength(count);
      expect(await schedule()).toEqual(scheduled);
      expect(await observe(guest, 'v1', ['v1'], registered)).toBe(initial);
    };
    await repeat(false);
    console.info(
      `[server pilot] One plan and one apply installed Node.js ${installed} through mise, then started ${account}'s v1 service. Restored the scheduled backup. A clean repeat changed nothing, with no registration.`,
    );

    tags('web, monitor');
    await planFor(web, register);
    // The inventory cannot promise a live registry. Make it unavailable between
    // plan and apply, then restore it so the Hub can finish the outstanding work.
    await run('systemctl --user stop pilot-monitor.service');
    const unavailable = await apply();
    expect(unavailable.code, unavailable.stderr + unavailable.stdout).toBe(65);
    expect(applied.parse(JSON.parse(unavailable.stdout)).run.operations).toMatchObject([
      { detail: 'already holds', id: web, status: 'completed' },
      {
        detail: expect.stringMatching(/check exited 40.*scripts.yaml/u),
        id: register,
        status: 'failed',
      },
    ]);
    expect(await run('cat registrations')).toBe('');
    await monitor();
    await repeat(true);
    console.info(
      '[server pilot] Registration reported check exit 40 during an outage. Restoring the registry yielded one registration, including after repeat apply.',
    );

    // No delivery. The Hub plans from the last report, and a new sample distinguishes
    // the backup made during this outage from the one already on disk.
    relay.hold(true);
    await expect.poll(list, wait).toMatchObject([{ state: 'reported' }]);
    version('v2');
    // Node.js is installed, so no package operation is planned and the step waits for nothing.
    await planFor(release, web, register);
    const missed = await apply();
    expect(missed.code, missed.stderr + missed.stdout).toBe(75);
    expect(JSON.parse(missed.stdout)).toMatchObject({
      behind: { reason: 'unreached' },
      outcome: 'not-pushed',
    });
    const before = history(database).length;
    const cut = (
      await run('date -u +%Y-%m-%dT%H:%M:%S.000Z && echo offline > "$HOME/pilot/sample"')
    ).trim();
    await restore(guest, 'offline');
    const events = `"$HOME/.local/state/handspike/jobs/${scheduled.installation}/events.jsonl"`;
    const offline = async () =>
      (await run(`cat ${events}`))
        .trim()
        .split('\n')
        .map((line) => occurrenceSchema.parse(JSON.parse(line)))
        .find((event) => event.event === 'completed' && event.scheduledAt > cut);
    await expect.poll(offline, wait).toBeDefined();
    const occurrence = await offline();
    expect(await observe(guest, 'v1', ['v1'], true)).toBe(initial);
    expect(await list()).toMatchObject([{ behind: true, state: 'reported' }]);
    relay.hold(false);
    await settled();
    const attempts = history(database).slice(before);
    // Reports can arrive before the Agent connection is ready to carry a push.
    for (const attempt of attempts.slice(0, -1)) {
      expect(attempt).toMatchObject({
        accepted: undefined,
        outcome: 'refused',
        refusal: 'The Node has no Agent connection',
      });
      expect(attempt.operations.every((op) => op.status === 'skipped')).toBe(true);
    }
    expect(attempts.at(-1)).toMatchObject({
      operations: [
        { id: release, status: 'completed' },
        { id: web, status: 'completed' },
        { detail: 'already holds', id: register, status: 'completed' },
      ],
      outcome: 'accepted',
    });
    await expect
      .poll(async () => JSON.parse(success(await hub('activity', node))), wait)
      .toContainEqual(expect.objectContaining({ event: 'completed', occurrence, source: 'job' }));
    await observe(guest, 'v2', ['v1', 'v2'], true);
    console.info(
      `[server pilot] Restored the offline backup due ${occurrence!.scheduledAt}. One catch-up run served v2 and cleared the behind mark.`,
    );

    // The test-only drop-in keeps restart waiting after Node.js starts serving.
    // It affects neither the recipe nor the Agent. Only the rig can release it.
    await run(`set -e
      mkdir "$HOME/.config/systemd/user/pilot.service.d"
      cat > "$HOME/.config/systemd/user/pilot.service.d/pause.conf" <<'UNIT'
[Service]
ExecStartPost=/usr/bin/timeout 75 /bin/sh -c 'until test -f resume; do sleep 0.2; done'
UNIT
      systemctl --user daemon-reload`);
    version('v3');
    await planFor(release, web, register);
    const prior = history(database).length;
    const following = apply();
    await expect
      .poll(async () => (await guest.run(`curl -fsS --max-time 2 ${endpoint}`)).stdout, {
        ...wait,
        timeout: 60000,
      })
      .toBe('v3');
    const third = await observe(guest, 'v3', ['v1', 'v2', 'v3'], true);
    expect((await run('systemctl --user show pilot.service -p SubState --value')).trim()).toBe(
      'start-post',
    );
    relay.hold(true);
    await expect
      .poll(list, { ...wait, timeout: 15000 })
      .toMatchObject([{ behind: true, state: 'reported' }]);
    const working = history(database).slice(prior);
    expect(working).toMatchObject([
      {
        operations: [
          { id: release, status: 'completed' },
          { id: web, status: 'working' },
          { id: register, status: 'pending' },
        ],
        outcome: 'accepted',
      },
    ]);
    const { run: identity } = working[0]!;
    await run('touch "$HOME/pilot/resume"');
    await expect
      .poll(
        async () =>
          JSON.parse(await run(`${runtime} -e ${shellWord(localResult)} ${shellWord(identity)}`)),
        wait,
      )
      .toEqual(['working', 'completed']);
    expect(history(database).slice(prior)).toEqual(working);
    relay.hold(false);
    const confirmed = completed(await following);
    expect(confirmed.run).toBe(identity);
    expect(confirmed.operations.at(-1)).toMatchObject({ detail: 'already holds', id: register });
    await settled();
    expect(history(database)).toHaveLength(prior + 1);
    expect(await observe(guest, 'v3', ['v1', 'v2', 'v3'], true)).toBe(third);
    expect(await schedule()).toEqual(scheduled);
    console.info(
      `[server pilot] Run ${identity} completed web locally before confirmation. Reconciled v3 with three total starts, one registration and the original timer.`,
    );
  },
  900000,
);
