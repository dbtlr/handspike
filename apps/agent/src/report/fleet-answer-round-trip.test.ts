import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { nodeIdentitySchema, newInstanceIdentity } from '@handspike/api/identity.js';
import { sha256 } from '@handspike/engine/capture/files.js';
import { filesFile } from '@handspike/engine/formulas/files.js';
import { planNode } from '@handspike/hub/src/apply/plan.js';
import { authenticateWith, nodeCredentials } from '@handspike/hub/src/database/credentials.js';
import { openDatabase } from '@handspike/hub/src/database/open.js';
import { reportRecorder } from '@handspike/hub/src/database/reports.js';
import { lastReports, nodeStateStore } from '@handspike/hub/src/database/stores.js';
import { fleetAnswerSource } from '@handspike/hub/src/fleet-answer.js';
import { hubApp } from '@handspike/hub/src/http/app.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import type { Host } from '@loomcli/core';
import { afterEach, beforeEach, expect, test } from 'vite-plus/test';
import { z } from 'zod';

import { pairOnHub } from '../runs/round-trip-fixture.js';
import { holdCaptureScope, readCaptureScope } from '../state/capture-scope.js';
import { holdCheckInInterval, readCheckInInterval } from '../state/check-in-interval.js';
import { prepareStateFolder } from '../state/folder.js';
import { moveAsideForConflict, openLocalLog } from '../state/log.js';
import { captureNode } from './capture.js';
import { startCheckIns } from './check-in.js';
import type { CheckInLoop, Timers } from './check-in.js';
import { sendReport } from './hub-client.js';

// What the Hub names from the Fleet configuration, between the Hub and the Agent in one process
// over HTTP on the loopback (ADR-0043): the Hub names the capture scope and the check-in interval
// its Fleet configuration checkout declares, the Agent captures with the scope and checks in again
// at once when it changes, runs at the interval without restarting, and the Hub keeps the Node's
// home folder and platform and the interval the Agent runs at.

const version = '0.5.2';
const node = nodeIdentitySchema.parse('node-a');
const uid = process.getuid?.() ?? 0;
const platform = 'linux';

let scratch = '';
let home = '';
let checkout = '';

function write(root: string, path: string, text: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}

beforeEach(() => {
  scratch = makeScratchDirectory('agent-scope-round-trip');
  home = join(scratch, 'home');
  checkout = join(scratch, 'checkout');
  write(home, '.zshrc', 'export A=1\n');
  write(home, '.gitconfig', '[user]\n');
  write(checkout, 'fleet/hosts/node-a.yaml', 'name: node-a\nos: debian\n');
  write(checkout, 'layers/base/files/.zshrc', 'export A=1\n');
  // The Hub asks every Node for its packages; this Agent runs no programs, so it reports none.
  write(checkout, 'layers/base/packages.yaml', 'inventory: false\n');
});

type Scenario = {
  readonly loop: CheckInLoop;
  readonly database: ReturnType<typeof openDatabase>;
  readonly captures: () => number;
  readonly checkIn: () => Promise<void>;
  /** The waits of the timers still set, the next check-in's among them. */
  readonly waits: () => number[];
  readonly statePath: string;
  readonly intervalPath: string;
  readonly stop: () => Promise<void>;
};

// A Hub that names the capture scope of `checkout` unless `withCheckout` says it has none, and an
// Agent paired to it, started and idle after its first check-in.
async function start(
  { withCheckout = true, state = 'state' } = {},
  hubSays: { scope: boolean } = { scope: true },
): Promise<Scenario> {
  const database = openDatabase(join(scratch, 'hub.db'));
  const { agentCredential } = pairOnHub(database, node, new Date().toISOString());
  const source = fleetAnswerSource({ checkout, warn: () => {} });
  const app = hubApp({
    authenticate: authenticateWith(nodeCredentials(database)),
    ...(withCheckout
      ? { fleetAnswerFor: async (name) => (hubSays.scope ? source(name) : {}) }
      : {}),
    readiness: () => undefined,
    recordReport: reportRecorder(database, () => new Date().toISOString()),
    version,
  });
  const server = Bun.serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 });
  const paths = prepareStateFolder(join(scratch, state), uid, platform, () => {});
  const host = { cwd: home, env: {}, home, platform } as Partial<Host> as Host;
  const scope = holdCaptureScope({ path: paths.captureScope, platform, warn: () => {} });
  const interval = holdCheckInInterval({
    optionSeconds: 900,
    path: paths.checkInInterval,
    platform,
    warn: () => {},
  });
  // Every timer the loop sets, which the test fires by hand.
  const set: { ms: number; run: () => void; cancelled: boolean }[] = [];
  const live = () => set.filter((timer) => !timer.cancelled);
  const timers: Timers = {
    set: (ms, run) => {
      const timer = { cancelled: false, ms, run };
      set.push(timer);
      return () => {
        timer.cancelled = true;
      };
    },
  };
  const controller = new AbortController();
  let captures = 0;
  const loop = startCheckIns({
    adoptCaptureScope: scope.adopt,
    adoptCheckInInterval: interval.adopt,
    capture: async (signal) => {
      captures += 1;
      return captureNode({ host, name: node, scope: scope.current(), signal });
    },
    clock: () => new Date(),
    completedAttempts: () => [],
    facts: ((instance) => () => ({
      formulas: [{ name: filesFile.name, version: filesFile.version }],
      instance,
      node: { home, platform },
      versions: { agent: version },
    }))(newInstanceIdentity()),
    intervalSeconds: interval.current(),
    log: openLocalLog({ now: new Date().toISOString(), paths, platform }),
    moveAside: (old, now) => moveAsideForConflict(old, { now, paths, platform }),
    random: () => 0.5,
    send: async (report, signal) =>
      sendReport({
        credential: agentCredential,
        fetch: async (url, init) => fetch(url, init),
        hubOrigin: `http://127.0.0.1:${server.port}`,
        report,
        signal,
        version,
      }),
    signal: controller.signal,
    timers,
    warn: () => {},
  });
  await loop.idle();
  return {
    captures: () => captures,
    // Fires the wait for the next check-in, the one timer an idle loop that got every answer has.
    checkIn: async () => {
      const [next, ...others] = live();
      if (next === undefined || others.length > 0) {
        throw new Error(`The loop has ${live().length} timers set, not one.`);
      }
      next.cancelled = true;
      next.run();
      await loop.idle();
    },
    database,
    intervalPath: paths.checkInInterval,
    loop,
    statePath: paths.captureScope,
    stop: async () => {
      controller.abort();
      await loop.idle();
      loop.log().close();
      await server.stop(true);
      database.close();
    },
    waits: () => live().map((timer) => timer.ms),
  };
}

const filesStateSchema = z.object({
  data: z.object({ files: z.array(z.object({ path: z.string() })) }),
});

// The paths the Hub's Node state lists for the `files` provider.
function filesHeld(database: Scenario['database']): string[] | undefined {
  const parsed = filesStateSchema.safeParse(nodeStateStore(database).get(node)?.state.files);
  return parsed.success ? parsed.data.data.files.map((file) => file.path) : undefined;
}

let running: Scenario | undefined;

afterEach(async () => {
  await running?.stop();
  running = undefined;
});

test('the Hub names the declared scope, the Agent captures with it at once, and the Hub holds the Node facts', async () => {
  running = await start();
  // The first check-in learns the scope, and the Agent checks in again without waiting.
  expect(running.captures()).toBe(2);
  expect(filesHeld(running.database)).toEqual(['~/.zshrc']);
  // The Agent keeps the files alone, not the fixed workspace root the Hub names for older Agents.
  expect(readCaptureScope(running.statePath).scope).toEqual({
    files: ['~/.zshrc'],
    packages: { inventory: false, items: [] },
  });
  expect(lastReports(running.database).get(node)).toMatchObject({ home, platform });
});

test('the Hub plans a sensitive value or mode change from file hashes and metadata alone', async () => {
  const wanted = 'export TOKEN=first\n';
  const changed = 'export TOKEN=other\n';
  write(checkout, 'layers/base/files/.zshrc', wanted);
  write(checkout, 'layers/base/files.yaml', '"~/.zshrc": {mode: "0600"}');
  write(checkout, 'layers/base/files/.gitconfig', '[user]\n');
  write(home, '.zshrc', wanted);
  chmodSync(join(home, '.zshrc'), 0o600);
  running = await start();
  const { database } = running;
  const plan = () =>
    planNode({ checkout, database, now: () => new Date().toISOString() }, node, 'operator');
  const observed = nodeStateStore(database).get(node)?.state.files;
  expect(observed).toMatchObject({
    data: {
      files: [
        { path: '~/.gitconfig', sha256: sha256('[user]\n') },
        { mode: 0o600, path: '~/.zshrc', sha256: sha256(wanted) },
      ],
    },
  });
  expect(observed).not.toHaveProperty('data.files.0.content');
  expect(observed).not.toHaveProperty('data.files.1.content');
  expect(await plan()).toMatchObject({ kind: 'planned', plan: { changes: [], run: [] } });

  const update = (text: string, mode: number) => {
    const inputs = {
      content: wanted,
      mode: 0o600,
      path: '~/.zshrc',
      replaces: sha256(text),
      replacesMode: mode,
    };
    return {
      kind: 'planned',
      plan: {
        changes: [{ action: 'update', item: '~/.zshrc' }],
        run: [{ operation: { inputs } }],
      },
    };
  };
  write(home, '.zshrc', changed);
  await running.checkIn();
  expect(await plan()).toMatchObject(update(changed, 0o600));

  write(home, '.zshrc', wanted);
  chmodSync(join(home, '.zshrc'), 0o640);
  await running.checkIn();
  expect(await plan()).toMatchObject(update(wanted, 0o640));
});

test('a changed checkout reaches the Agent, which checks in again at once', async () => {
  running = await start();
  write(checkout, 'layers/base/files/.gitconfig', '[user]\n');
  const before = running.captures();
  await running.checkIn();
  // The check-in learns the new scope from its report, then captures once more.
  expect(running.captures()).toBe(before + 2);
  expect(filesHeld(running.database)).toEqual(['~/.gitconfig', '~/.zshrc']);
  expect(readCaptureScope(running.statePath).scope?.files).toEqual(['~/.gitconfig', '~/.zshrc']);
});

test('a Hub with no checkout names no scope, and the Agent captures as before', async () => {
  running = await start({ withCheckout: false });
  expect(running.captures()).toBe(1);
  expect(filesHeld(running.database)).toEqual([]);
  expect(readCaptureScope(running.statePath)).toEqual({});
});

test('an Agent that holds a scope keeps it when an answer names none', async () => {
  const hubSays = { scope: true };
  running = await start({}, hubSays);
  expect(filesHeld(running.database)).toEqual(['~/.zshrc']);
  hubSays.scope = false;
  const before = running.captures();
  await running.checkIn();
  expect(running.captures()).toBe(before + 1);
  expect(filesHeld(running.database)).toEqual(['~/.zshrc']);
  expect(readCaptureScope(running.statePath).scope?.files).toEqual(['~/.zshrc']);
});

test('a running Agent moves to the interval its Node file sets without restarting, and the Hub holds it', async () => {
  running = await start();
  // The file sets none, so the Agent runs at its option's interval and keeps none.
  expect(lastReports(running.database).get(node)?.intervalSeconds).toBe(900);
  expect(running.waits()).toEqual([900_000]);
  expect(readCheckInInterval(running.intervalPath)).toEqual({});
  write(checkout, 'fleet/hosts/node-a.yaml', 'name: node-a\nos: debian\ncheckInInterval: 60\n');
  const before = running.captures();
  await running.checkIn();
  // The check-in's report learns the interval; a prompt report, without a capture, names it.
  expect(running.captures()).toBe(before + 1);
  expect(lastReports(running.database).get(node)?.intervalSeconds).toBe(60);
  expect(running.waits()).toEqual([60_000]);
  expect(readCheckInInterval(running.intervalPath)).toEqual({ seconds: 60 });
  // A file that sets it empty returns the Agent to its option's interval and drops the one kept.
  write(checkout, 'fleet/hosts/node-a.yaml', 'name: node-a\nos: debian\ncheckInInterval:\n');
  await running.checkIn();
  expect(lastReports(running.database).get(node)?.intervalSeconds).toBe(900);
  expect(running.waits()).toEqual([900_000]);
  expect(readCheckInInterval(running.intervalPath)).toEqual({});
});

test('an interval out of bounds leaves the Agent at the one it runs at, and still names the scope', async () => {
  running = await start();
  write(checkout, 'fleet/hosts/node-a.yaml', 'name: node-a\nos: debian\ncheckInInterval: 120\n');
  await running.checkIn();
  expect(running.waits()).toEqual([120_000]);
  write(checkout, 'fleet/hosts/node-a.yaml', 'name: node-a\nos: debian\ncheckInInterval: 5\n');
  write(checkout, 'layers/base/files/.gitconfig', '[user]\n');
  await running.checkIn();
  expect(lastReports(running.database).get(node)?.intervalSeconds).toBe(120);
  expect(running.waits()).toEqual([120_000]);
  expect(readCheckInInterval(running.intervalPath)).toEqual({ seconds: 120 });
  expect(readCaptureScope(running.statePath).scope?.files).toEqual(['~/.gitconfig', '~/.zshrc']);
});
