import type { Database } from 'bun:sqlite';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';

import { credentialHash } from '@handspike/api/credential.js';
import type { CredentialHash } from '@handspike/api/credential.js';
import { hubClient } from '@handspike/api/hub-client.js';
import type { HubClient } from '@handspike/api/hub-client.js';
import { newInstanceIdentity, nodeIdentitySchema } from '@handspike/api/identity.js';
import type { NodeIdentity, RunIdentity } from '@handspike/api/identity.js';
import type { Report } from '@handspike/api/report.js';
import type { RunOperation } from '@handspike/api/run.js';
import { localExecutor } from '@handspike/engine/executor/local.js';
import { recheck } from '@handspike/engine/formula/drift.js';
import { builtInFormulas, retiredFormulas } from '@handspike/engine/formulas/index.js';
import { applyFinisher } from '@handspike/hub/src/apply/finisher.js';
import { pushLockFolder } from '@handspike/hub/src/apply/push-lock.js';
import {
  authenticateWith,
  newCredentialSet,
  nodeCredentials,
} from '@handspike/hub/src/database/credentials.js';
import { openDatabase } from '@handspike/hub/src/database/open.js';
import { reportRecorder } from '@handspike/hub/src/database/reports.js';
import { runStore } from '@handspike/hub/src/database/runs.js';
import type { RunRecord } from '@handspike/hub/src/database/runs.js';
import { fleetAnswerSource } from '@handspike/hub/src/fleet-answer.js';
import { hubApp } from '@handspike/hub/src/http/app.js';
import { requestHandlers } from '@handspike/hub/src/requests/requests.js';
import { runPusher } from '@handspike/hub/src/runs/push.js';
import type { RunPusher } from '@handspike/hub/src/runs/push.js';
import { processHandle } from '@loomcli/core';
import type { Host } from '@loomcli/core';

import { agentApp } from '../http/app.js';
import { captureNode } from '../report/capture.js';
import {
  captureGraceMs,
  defaultCaptureBoundMs,
  defaultDriftBoundMs,
  startCheckIns,
} from '../report/check-in.js';
import type { CheckInLoop, Timers } from '../report/check-in.js';
import { driftPass } from '../report/drift.js';
import { sendReport } from '../report/hub-client.js';
import { scriptChecks } from '../report/scripts.js';
import { holdCaptureScope } from '../state/capture-scope.js';
import { prepareStateFolder } from '../state/folder.js';
import { openKeptStore } from '../state/kept.js';
import type { KeptStore } from '../state/kept.js';
import { moveAsideForConflict, openLocalLog } from '../state/log.js';
import type { LocalLog } from '../state/log.js';
import { settleRunsAtStart } from './at-start.js';
import type { RunQueueOptions, RunQueue } from './queue.js';
import { startRunQueue } from './queue.js';

// What the round trips between the real Hub and the real Agent share: the Hub over its own
// database, served on the loopback, and the Agent with its check-in loop and run queue on a real
// state folder, both paired at the Agent's origin, each able to stop and start again where it was.

export const uid = process.getuid?.() ?? 0;
export const version = '0.5.2';
export const node = nodeIdentitySchema.parse('node-a');
export const intervalSeconds = 900;
export const platform = 'linux';

// Timers the test fires by hand. A check-in waits the interval exactly (`random` is 0.5); a
// capture's bound and grace are never fired; a drift pass's bound is fired as `drift-bound`, and
// is the only bound set while a pass runs, since the capture before it has ended; every other
// timer is a retry after no answer.
type HandTimer = 'check-in' | 'retry' | 'drift-bound';
export type HandTimers = Timers & {
  readonly fire: (kind: HandTimer) => void;
  readonly has: (kind: HandTimer) => boolean;
};

function timerKind(ms: number): HandTimer | 'capture' {
  if (ms === intervalSeconds * 1000) {
    return 'check-in';
  }
  return ms === defaultCaptureBoundMs || ms === captureGraceMs ? 'capture' : 'retry';
}

export function handTimers(): HandTimers {
  const pending = new Set<{ readonly ms: number; readonly run: () => void }>();
  const find = (kind: HandTimer) =>
    [...pending].find(({ ms }) =>
      kind === 'drift-bound' ? ms === defaultDriftBoundMs : timerKind(ms) === kind,
    );
  return {
    fire: (kind) => {
      const due = find(kind);
      if (due === undefined) {
        throw new Error(`No ${kind} timer is set.`);
      }
      pending.delete(due);
      due.run();
    },
    has: (kind) => find(kind) !== undefined,
    set: (ms, run) => {
      const timer = { ms, run };
      pending.add(timer);
      return () => {
        pending.delete(timer);
      };
    },
  };
}

/** Polls `condition` on the loopback's own pace until it holds, failing after `timeoutMs`. */
export async function until(
  condition: () => boolean,
  what: string,
  timeoutMs = 15_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting until ${what}.`);
    }
    // oxlint-disable-next-line eslint/no-await-in-loop -- bounded polling on loopback I/O.
    await Bun.sleep(5);
  }
}

// A real host whose programs run with a plain PATH, for the local executor in a scratch home.
function scratchHost(home: string): Host {
  const handle = processHandle();
  return {
    env: { HOME: home, PATH: '/usr/bin:/bin' },
    home,
    platform,
    spawn: (command, args, options) =>
      handle.spawn(command, args, {
        ...options,
        cwd: options?.cwd ?? '/',
        env: options?.env ?? {},
      }),
  } as Partial<Host> as Host;
}

export const now = (): string => new Date().toISOString();

/** The Node's part of a pairing the Hub recorded: the Agent and CLI credentials, and the Hub's hash. */
export type NodePart = {
  readonly agentCredential: string;
  readonly cliCredential: string;
  readonly hubCredentialSha256: CredentialHash;
};

/**
 * Pairs `node` on the Hub's `database` at `at` directly, as an approval of its pairing request
 * would (ADR-0053), with the Agent's listener at `agentOrigin` when given, and gives the Node's part.
 */
export function pairOnHub(
  database: Database,
  pairedNode: NodeIdentity,
  at: string,
  agentOrigin?: string,
): NodePart {
  const set = newCredentialSet();
  nodeCredentials(database).record(pairedNode, set, at, undefined, agentOrigin);
  return {
    agentCredential: set.agentCredential,
    cliCredential: set.cliCredential,
    hubCredentialSha256: credentialHash(set.hubCredential),
  };
}

// The Hub's clock: the real time, moved forward by `advanceClock`, so a test need not wait out the
// Agent's reporting interval.
let hubSkewMs = 0;
const hubNow = (): string => new Date(Date.now() + hubSkewMs).toISOString();

/** The Hub: its database, its real `pushRun`, and the HTTP server it can stop and start again. */
export type LiveHub = {
  readonly database: Database;
  readonly pusher: RunPusher;
  /** The folder of the Hub's push locks. */
  readonly pushLocks: string;
  readonly push: (operations: readonly RunOperation[]) => Promise<RunIdentity>;
  /** The CLI's requests to the Hub (ADR-0046), sent over HTTP with the Node's CLI credential. */
  readonly cli: () => HubClient;
  readonly record: (run: RunIdentity) => RunRecord;
  /** The Hub's time, an instant in `toISOString` form. */
  readonly now: () => string;
  /** Moves the Hub's clock forward. */
  readonly advanceClock: (ms: number) => void;
  origin: string;
  readonly stop: () => Promise<void>;
  readonly start: () => void;
};

/** The Agent: its HTTP app, check-in loop, and run queue on a real state folder. */
export type LiveAgent = {
  readonly loop: CheckInLoop;
  readonly queue: RunQueue;
  readonly timers: HandTimers;
  readonly home: string;
  /** Every report the Agent sent to the Hub, in the order sent. */
  readonly sent: readonly Report[];
  /** The desired state the Agent keeps for drift, when the round trip keeps it. */
  readonly kept: KeptStore | undefined;
  readonly stop: () => Promise<void>;
};

export type RoundTrip = {
  readonly hub: LiveHub;
  /** The Agent as last started. */
  agent: LiveAgent;
  /** Stops the Agent, which leaves its state folder, home, and address as they are. */
  readonly stopAgent: () => Promise<void>;
  /** Stops the Hub's finisher, which `stopRoundTrip` does before it closes the database. */
  readonly stopFinisher: () => Promise<void>;
  /** Starts the Agent again on its state folder and address, after `stopAgent`. */
  readonly restartAgent: () => Promise<LiveAgent>;
};

export type RoundTripOptions = {
  readonly authorize?: RunQueueOptions['authorize'];
  /**
   * A checkout of the Fleet configuration. With it the Hub names each Node its capture scope and
   * finishes the apply of a Node that is behind at its reports, and the Agent captures with the
   * real capture sources, within that scope, and reports its home folder.
   */
  readonly fleet?: string;
  /**
   * With it the Agent keeps each operation's desired state in its real kept store, and each
   * check-in made while it holds no run re-checks it and reports drift (ADR-0032, ADR-0043), as
   * `serve` does. Without it the Agent keeps nothing and reports no drift.
   */
  readonly drift?: boolean;
};

export async function startRoundTrip(
  scratch: string,
  { drift, fleet, authorize }: RoundTripOptions = {},
): Promise<RoundTrip> {
  // The Agent's server is first made before the pairing, so the Hub can pair the Node at its real
  // origin; its app is set once it exists.
  const serving: { app?: ReturnType<typeof agentApp> | undefined } = {};
  const serveAgent = (port: number) =>
    Bun.serve({
      fetch: async (request) =>
        serving.app === undefined
          ? new Response('not ready', { status: 503 })
          : serving.app.fetch(request),
      hostname: '127.0.0.1',
      port,
    });
  let agentServer = serveAgent(0);
  const agentPort = agentServer.port ?? 0;
  const agentOrigin = `http://127.0.0.1:${agentPort}`;

  // What is opened so far, closed in reverse when a later step throws, so nothing leaks.
  const closers: (() => Promise<void> | void)[] = [];
  try {
    const database = openDatabase(join(scratch, 'hub.db'));
    closers.push(() => database.close());
    hubSkewMs = 0;
    const issued = pairOnHub(database, node, hubNow(), agentOrigin);
    const pusher = runPusher({ database, now: hubNow, version });
    const pushLocks = pushLockFolder(join(scratch, 'hub.db'));
    const finisher =
      fleet === undefined
        ? undefined
        : applyFinisher({
            checkout: fleet,
            database,
            now: hubNow,
            pushLocks,
            pusher,
            version,
            warn: () => {},
          });
    // Stopped before the database closes: the closers run in reverse.
    closers.push(async () => finisher?.stop());
    const source =
      fleet === undefined ? undefined : fleetAnswerSource({ checkout: fleet, warn: () => {} });
    const hubServe = hubApp({
      authenticate: authenticateWith(nodeCredentials(database)),
      readiness: () => undefined,
      recordReport: reportRecorder(database, hubNow),
      requests: requestHandlers({
        checkout: fleet,
        database,
        now: hubNow,
        pushLocks,
        pusher,
        warn: () => {},
      }),
      ...(source === undefined ? {} : { fleetAnswerFor: source }),
      ...(finisher === undefined
        ? {}
        : {
            reportRecorded: (reported, report) => {
              void finisher.afterReport(reported, report);
            },
          }),
      version,
    });
    let hubServer: ReturnType<typeof Bun.serve> | undefined;
    let hubPort = 0;
    const runs = runStore(database);
    const hub: LiveHub = {
      advanceClock: (ms) => {
        hubSkewMs += ms;
      },
      cli: () => hubClient({ credential: issued.cliCredential, origin: hub.origin, version }),
      database,
      now: hubNow,
      origin: '',
      push: async (operations) => {
        const result = await pusher.pushRun(node, operations);
        if (result.kind !== 'pushed' || result.outcome !== 'accepted') {
          throw new Error(`The push was not accepted: ${JSON.stringify(result)}`);
        }
        return result.run;
      },
      pushLocks,
      pusher,
      record: (run) => {
        const record = runs.get(run);
        if (record === undefined) {
          throw new Error(`The Hub holds no run ${run}.`);
        }
        return record;
      },
      start: () => {
        hubServer = Bun.serve({ fetch: hubServe.fetch, hostname: '127.0.0.1', port: hubPort });
        hubPort = hubServer.port ?? 0;
        hub.origin = `http://127.0.0.1:${hubPort}`;
      },
      stop: async () => {
        await hubServer?.stop(true);
        hubServer = undefined;
      },
    };
    hub.start();
    closers.push(async () => hub.stop());

    const home = join(scratch, 'home');
    mkdirSync(home);

    // Starts the Agent on its state folder: a first start opens a new log, a later one the log it left.
    const startAgent = async (): Promise<LiveAgent> => {
      const paths = prepareStateFolder(join(scratch, 'agent'), uid, platform, () => {});
      const timers = handTimers();
      const controller = new AbortController();
      let captures = 0;
      const sent: Report[] = [];
      const log = openLocalLog({ now: now(), paths, platform });
      let openLog = (): LocalLog => log;
      let kept: KeptStore | undefined;
      try {
        const endAtStart = settleRunsAtStart(log, now());
        const scope = holdCaptureScope({ path: paths.captureScope, platform, warn: () => {} });
        const host = scratchHost(home);
        const executor = localExecutor(host, new AbortController().signal);
        kept =
          drift === true
            ? openKeptStore({ now: now(), paths, platform, warn: () => {} })
            : undefined;
        const store = kept;
        const scripts = store && scriptChecks(store);
        // Set once the queue exists: the loop asks it how many runs it holds.
        const started: { queue?: RunQueue } = {};
        const loop = startCheckIns({
          adoptCaptureScope: scope.adopt,
          capture:
            fleet === undefined
              ? // Each capture finds something new, so each logs one `observed` entry.
                async () => {
                  captures += 1;
                  return [
                    {
                      data: { capture: captures },
                      provider: 'probe',
                      status: 'captured',
                      summary: '',
                    },
                  ];
                }
              : async (signal) =>
                  captureNode({
                    host,
                    kept: store?.all(),
                    name: node,
                    scope: scope.current(),
                    signal,
                  }),
          clock: () => new Date(),
          completedAttempts: () => [],
          ...(store === undefined || scripts === undefined
            ? {}
            : {
                drift: {
                  pass: async (stop: AbortSignal) =>
                    driftPass(
                      {
                        clock: () => new Date(),
                        // As `serve` does: a pass abandoned at its bound stops its program.
                        executor: localExecutor(host, stop),
                        formulas: builtInFormulas,
                        recheck,
                        retired: retiredFormulas,
                        store,
                      },
                      stop,
                    ),
                  runsHeld: () => started.queue?.held() ?? 0,
                  scripts: scripts.capture,
                },
              }),
          facts: ((instance) => () => ({
            formulas: [...builtInFormulas.values()].map(({ name, version: at }) => ({
              name,
              version: at,
            })),
            instance,
            ...(fleet === undefined ? {} : { node: { home, platform } }),
            versions: { agent: version },
          }))(newInstanceIdentity()),
          intervalSeconds,
          log,
          moveAside: (old, at) => moveAsideForConflict(old, { now: at, paths, platform }),
          random: () => 0.5,
          send: async (report, signal) => {
            sent.push(report);
            return sendReport({
              credential: issued.agentCredential,
              fetch: async (url, init) => fetch(url, init),
              hubOrigin: hub.origin,
              report,
              signal,
              version,
            });
          },
          signal: controller.signal,
          timers,
          warn: () => {},
        });
        openLog = () => loop.log();
        const queue = startRunQueue({
          ...(authorize ? { authorize } : {}),
          backupDir: () => mkdtempSync(join(scratch, 'backups-')),
          clock: () => new Date(),
          endAtStart,
          executor,
          formulas: builtInFormulas,
          // Without `drift`, the round trips prove the protocol and keep nothing.
          kept: store ?? { apply: () => {} },
          loop,
          scripts,
          signal: controller.signal,
        });
        started.queue = queue;
        serving.app = agentApp({
          instance: newInstanceIdentity(),
          pairing: { hubCredentialSha256: issued.hubCredentialSha256, node },
          readiness: () => loop.log().readiness(),
          runs: queue,
          version,
        });
        const live: LiveAgent = {
          home,
          kept: store,
          loop,
          queue,
          sent,
          stop: async () => {
            controller.abort();
            await queue.idle();
            await loop.idle();
            openLog().close();
            store?.close();
          },
          timers,
        };
        // The check-in at start reports, so the Hub holds the Node's log and its Agent's version.
        await loop.idle();
        return live;
      } catch (error) {
        // The Agent never started, so nothing else closes the log: `live.stop` is not handed out.
        controller.abort();
        openLog().close();
        kept?.close();
        throw error;
      }
    };

    let agentRunning = true;
    const trip: RoundTrip = {
      agent: await startAgent(),
      hub,
      restartAgent: async () => {
        agentRunning = true;
        agentServer = serveAgent(agentPort);
        trip.agent = await startAgent();
        return trip.agent;
      },
      stopAgent: async () => {
        if (agentRunning) {
          agentRunning = false;
          await trip.agent.stop();
          await agentServer.stop(true);
          serving.app = undefined;
        }
      },
      stopFinisher: async () => finisher?.stop(),
    };
    closers.push(async () => trip.stopAgent());
    return trip;
  } catch (error) {
    for (const close of closers.toReversed()) {
      try {
        // oxlint-disable-next-line eslint/no-await-in-loop -- each closes after the one opened later.
        await close();
      } catch {
        // The failure that brought us here is the one to report; the other closers still run.
      }
    }
    await agentServer.stop(true);
    throw error;
  }
}

/** Stops the Agent, if it runs, the Hub and its finisher, and closes the Hub's database. */
export async function stopRoundTrip({ hub, stopAgent, stopFinisher }: RoundTrip): Promise<void> {
  // Each step runs whatever the one before it did, so a failed stop never leaves the database open.
  try {
    await stopAgent();
  } finally {
    try {
      await hub.stop();
      await stopFinisher();
    } finally {
      hub.database.close();
    }
  }
}
