import type { Database } from 'bun:sqlite';
import { chmodSync, cpSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { newInstanceIdentity, nodeIdentitySchema } from '@handspike/api/identity.js';
import { sha256 } from '@handspike/engine/capture/files.js';
import type { CaptureOutcome } from '@handspike/engine/capture/types.js';
import { authenticateWith, nodeCredentials } from '@handspike/hub/src/database/credentials.js';
import { openDatabase } from '@handspike/hub/src/database/open.js';
import { reportRecorder } from '@handspike/hub/src/database/reports.js';
import { gapLog, nodeStateStore, stateShiftLog } from '@handspike/hub/src/database/stores.js';
import { hubApp } from '@handspike/hub/src/http/app.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import type { Host } from '@loomcli/core';
import { beforeEach, expect, test } from 'vite-plus/test';

import { pairOnHub } from '../runs/round-trip-fixture.js';
import { prepareStateFolder } from '../state/folder.js';
import type { AgentStatePaths } from '../state/folder.js';
import { moveAsideForConflict, openLocalLog } from '../state/log.js';
import { captureNode } from './capture.js';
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

// What capture finds at each step, with no tool's capture source: the files the Fleet
// configuration declares, and `jobs`, standing in for any other source a lane supplies. The files
// fail to capture at step 1 and recover at step 2, then change at step 3; `jobs` appears at step 2.
const declared = (content: string): CaptureOutcome => ({
  data: { files: [{ content, exists: true, path: '~/.zshrc' }] },
  provider: 'files',
  status: 'captured',
  summary: '1 of 1 owned files present',
});
const filesFailed: CaptureOutcome = {
  provider: 'files',
  status: 'failed',
  summary: 'The capture was stopped before files finished: the time bound passed',
};
const noJobs: CaptureOutcome = { provider: 'jobs', status: 'absent', summary: 'no jobs' };
const jobs: CaptureOutcome = {
  data: { results: [] },
  provider: 'jobs',
  status: 'captured',
  summary: 'no results yet',
};
const steps: readonly (readonly CaptureOutcome[])[] = [
  [declared('export A=1\n'), noJobs],
  [filesFailed, noJobs],
  [declared('export A=1\n'), jobs],
  [declared('export A=2\n'), jobs],
];

let scratch = '';

beforeEach(() => {
  scratch = makeScratchDirectory('agent-report-round-trip');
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
  const { agentCredential } = pairOnHub(database, node, clock().toISOString());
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
    facts: ((instance) => () => ({
      formulas: [{ name: 'git.config', version: 1 }],
      instance,
      versions: { agent: version },
    }))(newInstanceIdentity()),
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
    // Each source logs only its own changes: the files' failure and recovery, in order, and the
    // change after it; the jobs once absent and once captured.
    expect(history(steady).map(({ payload }) => payload)).toEqual([
      steps[0]?.[0],
      steps[0]?.[1],
      steps[1]?.[0],
      steps[2]?.[0],
      steps[2]?.[1],
      steps[3]?.[0],
    ]);
    expect(stateOf(interrupted)).toEqual(stateOf(steady));
    expect(stateOf(steady)).toEqual({ files: steps[3]?.[0], jobs: steps[3]?.[1] });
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

test('replay preserves an older file body and digest, then records only metadata for the same file', async () => {
  const paths = state('agent');
  const text = 'export TOKEN=first\n';
  writeFileSync(join(scratch, '.zshrc'), text);
  chmodSync(join(scratch, '.zshrc'), 0o600);
  const file = {
    executable: false,
    exists: true,
    mode: 0o600,
    path: '~/.zshrc',
    sha256: sha256(text),
    size: Buffer.byteLength(text),
  };
  const outcome = { provider: 'files', status: 'captured', summary: '1 of 1 owned files present' };
  const now = stillClock().toISOString();
  const previous = openLocalLog({ now, paths, platform: 'linux' });
  const old = previous.append({
    kind: 'observed',
    occurredAt: now,
    payload: {
      ...outcome,
      data: { files: [{ ...file, content: 'export TOKEN=<redacted a7937b64>\n' }] },
    },
  });
  previous.close();

  const host = { cwd: scratch, env: {}, home: scratch, platform: 'linux' } as Partial<Host> as Host;
  const captured = await captureNode({
    host,
    name: node,
    scope: { files: [file.path] },
    signal: new AbortController().signal,
  });
  const hub = liveHub('hub', stillClock);
  const agent = startAgent(hub, paths, stillClock, 0, () => captured);
  try {
    await agent.loop.idle();
    await checkInAt(agent, 1);
    const current = { ...outcome, data: { files: [file] } };
    const entries = agent.loop.log().readSince(0, 10);
    // Every new capture source adds its own first entry after the files observation.
    expect(entries).toHaveLength(1 + captured.length);
    expect(entries.slice(0, 2)).toEqual([
      old,
      expect.objectContaining({ payload: current, sequence: 2 }),
    ]);
    expect(history(hub)).toEqual(entries);
    expect(stateOf(hub)?.files).toEqual(current);
    expect(gapLog(hub.database).list(node)).toEqual([]);
  } finally {
    agent.stop();
    await hub.stop();
    hub.database.close();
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
    expect(stateOf(hub)).toEqual({ files: steps[2]?.[0], jobs: steps[2]?.[1] });
  } finally {
    await hub.stop();
    hub.database.close();
  }
});

// A files result of about 300 KiB at each step: sixteen of them pass 4 MiB.
const largeFiles = (step: number): readonly CaptureOutcome[] => [
  {
    data: {
      files: Array.from({ length: 3000 }, (_unused, index) => ({
        exists: true,
        path: `~/.config/tool-${index}/step-${step}.conf`,
        sha256: 'a'.repeat(64),
      })),
    },
    provider: 'files',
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
  const agent = startAgent(hub, state('agent'), clock, 0, largeFiles);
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
