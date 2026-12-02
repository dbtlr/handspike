import type { Database } from 'bun:sqlite';
import { cpSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import { newInstanceIdentity, nodeIdentitySchema } from '@handspike/api/identity.js';
import type { CaptureOutcome } from '@handspike/engine/capture/types.js';
import { authenticateWith, nodeCredentials } from '@handspike/hub/src/database/credentials.js';
import { openDatabase } from '@handspike/hub/src/database/open.js';
import { reportRecorder } from '@handspike/hub/src/database/reports.js';
import { gapLog, nodeStateStore, stateShiftLog } from '@handspike/hub/src/database/stores.js';
import { hubApp } from '@handspike/hub/src/http/app.js';
import { makeScratchDirectory } from '@handspike/service/scratch-directory.js';
import { afterEach, beforeEach, expect, test } from 'vite-plus/test';

import { prepareStateFolder } from '../state/folder.js';
import type { AgentStatePaths } from '../state/folder.js';
import { moveAsideForConflict, openLocalLog } from '../state/log.js';
import { startCheckIns } from './check-in.js';
import type { CheckInLoop, Timers } from './check-in.js';
import { sendReport } from './hub-client.js';

// The Agent's check-in loop against the real Hub, over HTTP on the loopback (ADR-0043): an Agent
// that loses the Hub while its Node changes, and reports again once the Hub is back, leaves the
// Hub with the same Node state and history as an Agent that never lost it; and an Agent restored
// from a snapshot forks its log from the Hub's, starts a new log, and the Hub records the gap.

const uid = process.getuid?.() ?? 0;
const version = '0.5.2';
const node = nodeIdentitySchema.parse('node-a');
const intervalSeconds = 900;

// What capture finds at each step: git changes at steps 1 and 3, brew appears at step 2.
const steps: readonly (readonly CaptureOutcome[])[] = [
  [
    { data: { version: '2.40.0' }, provider: 'git', status: 'captured', summary: 'git 2.40.0' },
    { provider: 'brew', status: 'absent', summary: 'brew is not installed' },
  ],
  [
    { data: { version: '2.41.0' }, provider: 'git', status: 'captured', summary: 'git 2.41.0' },
    { provider: 'brew', status: 'absent', summary: 'brew is not installed' },
  ],
  [
    { data: { version: '2.41.0' }, provider: 'git', status: 'captured', summary: 'git 2.41.0' },
    { data: { formulae: [] }, provider: 'brew', status: 'captured', summary: 'brew 4.4.0' },
  ],
  [
    { data: { version: '2.42.0' }, provider: 'git', status: 'captured', summary: 'git 2.42.0' },
    { data: { formulae: [] }, provider: 'brew', status: 'captured', summary: 'brew 4.4.0' },
  ],
];

let scratch = '';

beforeEach(() => {
  scratch = makeScratchDirectory();
});

afterEach(() => {
  rmSync(scratch, { recursive: true });
});

// A Hub over its own database, served on the loopback, that can be stopped and started again on
// the same port, as a Hub restarted by its supervisor is.
type LiveHub = {
  readonly database: Database;
  readonly credential: string;
  origin: string;
  readonly stop: () => Promise<void>;
  readonly start: () => void;
};

function liveHub(name: string, clock: () => Date): LiveHub {
  const database = openDatabase(join(scratch, `${name}.db`));
  const { agentCredential } = nodeCredentials(database).pair(node, clock().toISOString());
  const app = hubApp({
    authenticate: authenticateWith(nodeCredentials(database)),
    readiness: () => undefined,
    recordReport: reportRecorder(database, () => clock().toISOString()),
    version,
  });
  let server: ReturnType<typeof Bun.serve> | undefined;
  let port = 0;
  const hub: LiveHub = {
    credential: agentCredential,
    database,
    origin: '',
    start: () => {
      server = Bun.serve({ fetch: app.fetch, hostname: '127.0.0.1', port });
      port = server.port ?? 0;
      hub.origin = `http://127.0.0.1:${port}`;
    },
    stop: async () => {
      await server?.stop(true);
      server = undefined;
    },
  };
  hub.start();
  return hub;
}

// Timers the test fires by hand: a scheduled check-in waits the interval, a retry less.
type HandTimers = Timers & {
  readonly fire: (kind: 'check-in' | 'retry') => void;
};

function handTimers(): HandTimers {
  const pending = new Set<{ readonly ms: number; readonly run: () => void }>();
  return {
    fire: (kind) => {
      const due = [...pending].find((timer) =>
        kind === 'check-in'
          ? timer.ms >= intervalSeconds * 1000
          : timer.ms < intervalSeconds * 1000,
      );
      if (due === undefined) {
        throw new Error(`No ${kind} timer is set.`);
      }
      pending.delete(due);
      due.run();
    },
    set: (ms, run) => {
      const timer = { ms, run };
      pending.add(timer);
      return () => {
        pending.delete(timer);
      };
    },
  };
}

type Agent = {
  readonly loop: CheckInLoop;
  readonly timers: HandTimers;
  readonly stop: () => void;
  step: number;
};

// Starts an Agent on `paths` that reports to `hub`, whose capture finds `outcomesAt` its step.
function startAgent(
  hub: LiveHub,
  paths: AgentStatePaths,
  clock: () => Date,
  step = 0,
  outcomesAt: (step: number) => readonly CaptureOutcome[] = (at) => steps[at] ?? [],
): Agent {
  const timers = handTimers();
  const controller = new AbortController();
  const agent: Agent = {
    loop: undefined as unknown as CheckInLoop,
    step,
    stop: () => {
      controller.abort();
      agent.loop.log().close();
    },
    timers,
  };
  const platform = 'linux';
  const loop = startCheckIns({
    capture: async () => outcomesAt(agent.step),
    clock,
    completedAttempts: () => [],
    facts: {
      formulas: [{ name: 'git.config', version: 1 }],
      instance: newInstanceIdentity(),
      versions: { agent: version },
    },
    intervalSeconds,
    log: openLocalLog({ now: clock().toISOString(), paths, platform }),
    moveAside: (old, now) => moveAsideForConflict(old, { now, paths, platform }),
    random: () => 0.5,
    send: async (report, signal) =>
      sendReport({
        credential: hub.credential,
        fetch: async (url, init) => fetch(url, init),
        hubOrigin: hub.origin,
        report,
        signal,
        version,
      }),
    signal: controller.signal,
    timers,
    warn: () => {},
  });
  return Object.assign(agent, { loop });
}

// Moves the Agent to `step` and runs the scheduled check-in it then makes.
async function checkInAt(agent: Agent, step: number): Promise<void> {
  agent.step = step;
  agent.timers.fire('check-in');
  await agent.loop.idle();
}

// The Hub's record of the Node, without what differs between two runs: the log identity, which is
// random, and the Hub's own times.
function history(hub: LiveHub) {
  return stateShiftLog(hub.database)
    .list(node)
    .map(({ digest, kind, occurredAt, payload, sequence }) => ({
      digest,
      kind,
      occurredAt,
      payload,
      sequence,
    }));
}

function stateOf(hub: LiveHub) {
  return nodeStateStore(hub.database).get(node)?.state;
}

function state(paths: string): AgentStatePaths {
  return prepareStateFolder(join(scratch, paths), uid, 'linux', () => {});
}

test('an Agent that lost the Hub while its Node changed leaves the Hub as one that never lost it', async () => {
  let time = Date.parse('2026-12-02T10:00:00.000Z');
  const clock = (): Date => new Date(time);
  const steady = liveHub('steady', clock);
  const interrupted = liveHub('interrupted', clock);
  const one = startAgent(steady, state('one'), clock);
  const two = startAgent(interrupted, state('two'), clock);
  try {
    await Promise.all([one.loop.idle(), two.loop.idle()]);

    // The steady Agent reports each change as it happens.
    for (const step of [1, 2, 3]) {
      time += intervalSeconds * 1000;
      // oxlint-disable-next-line eslint/no-await-in-loop -- one step after another.
      await checkInAt(one, step);
    }

    // The other loses the Hub across two changes, which it logs and cannot report.
    time = Date.parse('2026-12-02T10:00:00.000Z');
    await interrupted.stop();
    for (const step of [1, 2]) {
      time += intervalSeconds * 1000;
      // oxlint-disable-next-line eslint/no-await-in-loop -- one step after another.
      await checkInAt(two, step);
    }
    expect(history(interrupted)).toHaveLength(2);

    // The Hub comes back on the same port; the retry replays what changed, and a check-in follows.
    interrupted.start();
    two.timers.fire('retry');
    await two.loop.idle();
    time += intervalSeconds * 1000;
    await checkInAt(two, 3);

    expect(history(interrupted)).toEqual(history(steady));
    expect(history(steady)).toHaveLength(5);
    expect(stateOf(interrupted)).toEqual(stateOf(steady));
    expect(stateOf(steady)).toEqual({ brew: steps[3]?.[1], git: steps[3]?.[0] });
    expect(gapLog(interrupted.database).list(node)).toEqual([]);
  } finally {
    one.stop();
    two.stop();
    await steady.stop();
    await interrupted.stop();
    steady.database.close();
    interrupted.database.close();
  }
});

test('an Agent restored from a snapshot starts a new log, and the Hub records the gap', async () => {
  let time = Date.parse('2026-12-02T10:00:00.000Z');
  const clock = (): Date => new Date(time);
  const hub = liveHub('hub', clock);
  const paths = state('agent');
  const snapshot = join(scratch, 'snapshot');
  try {
    // The Agent reports step 0, and its state is snapshotted while it is stopped.
    const before = startAgent(hub, paths, clock);
    await before.loop.idle();
    const firstLog = before.loop.log().identity.identity;
    before.stop();
    cpSync(paths.logFolder, snapshot, { recursive: true });

    // It runs on and reports step 1.
    const after = startAgent(hub, paths, clock, 0);
    await after.loop.idle();
    time += intervalSeconds * 1000;
    await checkInAt(after, 1);
    after.stop();
    const heldBeforeRestore = history(hub).length;

    // The snapshot comes back, and the Node has moved on to step 2 meanwhile: the restored log
    // appends its own entries under sequences the Hub already holds with other content.
    rmSync(paths.logFolder, { recursive: true });
    cpSync(snapshot, paths.logFolder, { recursive: true });
    time += intervalSeconds * 1000;
    const restored = startAgent(hub, paths, clock, 2);
    await restored.loop.idle();
    const newLog = restored.loop.log().identity;
    restored.stop();

    expect(newLog.identity).not.toBe(firstLog);
    expect(newLog.origin.kind).toBe('moved-aside-conflict');
    const gaps = gapLog(hub.database).list(node);
    expect(gaps).toHaveLength(1);
    expect(gaps[0]).toMatchObject({
      log: newLog.identity,
      origin: { kind: 'moved-aside-conflict' },
      previous: { log: firstLog, sequence: heldBeforeRestore },
    });
    // Nothing the Hub held was changed, and its Node state is the new log's capture.
    expect(history(hub).slice(0, heldBeforeRestore)).toHaveLength(heldBeforeRestore);
    expect(stateOf(hub)).toEqual({ brew: steps[2]?.[1], git: steps[2]?.[0] });
  } finally {
    await hub.stop();
    hub.database.close();
  }
});

// A workspaces-like result of about 300 KiB at each step: sixteen of them pass 4 MiB.
const workspaces = (step: number): readonly CaptureOutcome[] => [
  {
    data: {
      repos: Array.from({ length: 3000 }, (_unused, index) => ({
        branch: 'main',
        dirty: false,
        head: 'a'.repeat(40),
        path: `/home/user/workspaces/repo-${index}-${step}`,
      })),
    },
    provider: 'workspaces',
    status: 'captured',
    summary: `step ${step}`,
  },
];

// A clock that stands still, for a test in which the Hub's times do not matter.
const stillClock = (): Date => new Date('2026-12-02T10:00:00.000Z');

test('a backlog larger than one report body reaches the Hub in reports that fit it', async () => {
  const clock = stillClock;
  const hub = liveHub('hub', clock);
  await hub.stop();
  const agent = startAgent(hub, state('agent'), clock, 0, workspaces);
  try {
    await agent.loop.idle();
    for (let step = 1; step < 16; step += 1) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- one step after another.
      await checkInAt(agent, step);
    }
    expect(agent.loop.log().lastSequence()).toBe(16);
    hub.start();
    agent.timers.fire('retry');
    await agent.loop.idle();
    expect(history(hub).map((entry) => entry.sequence)).toEqual(
      Array.from({ length: 16 }, (_unused, index) => index + 1),
    );
  } finally {
    agent.stop();
    await hub.stop();
    hub.database.close();
  }
}, 30_000);
