import type { Database } from 'bun:sqlite';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type { CredentialHash } from '@handspike/api/credential.js';
import { hubClient } from '@handspike/api/hub-client.js';
import type { HubClient } from '@handspike/api/hub-client.js';
import { newInstanceIdentity, nodeIdentitySchema } from '@handspike/api/identity.js';
import type { NodeIdentity, RunIdentity } from '@handspike/api/identity.js';
import { connectionPath } from '@handspike/api/paths.js';
import type { Report } from '@handspike/api/report.js';
import type { RunOperation } from '@handspike/api/run.js';
import { localExecutor } from '@handspike/engine/executor/local.js';
import { scriptedExecutor } from '@handspike/engine/executor/scripted.js';
import type { ScriptedProgram } from '@handspike/engine/executor/scripted.js';
import { recheck } from '@handspike/engine/formula/drift.js';
import type { Formula } from '@handspike/engine/formula/formula.js';
import { builtInFormulas, retiredFormulas } from '@handspike/engine/formulas/index.js';
import { applyFinisher } from '@handspike/hub/src/apply/finisher.js';
import { holdStalePending, pushLockFolder } from '@handspike/hub/src/apply/push-lock.js';
import { hasOpenRootWork } from '@handspike/hub/src/apply/standing-sudo.js';
import { agentConnections } from '@handspike/hub/src/database/agent-connections.js';
import { authenticateWith, nodeCredentials } from '@handspike/hub/src/database/credentials.js';
import { openDatabase } from '@handspike/hub/src/database/open.js';
import { pairForTest } from '@handspike/hub/src/database/pairing-fixture.js';
import { runsToEnd } from '@handspike/hub/src/database/procedures.js';
import { reportRecorder } from '@handspike/hub/src/database/reports.js';
import { runStore } from '@handspike/hub/src/database/runs.js';
import type { RunRecord } from '@handspike/hub/src/database/runs.js';
import { fleetAnswerSource } from '@handspike/hub/src/fleet-answer.js';
import { hubApp } from '@handspike/hub/src/http/app.js';
import type { CheckSsh } from '@handspike/hub/src/network/recovery.js';
import { networkRecovery } from '@handspike/hub/src/network/recovery.js';
import { procedureRunner } from '@handspike/hub/src/procedures/runner.js';
import type { ProcedureRunner } from '@handspike/hub/src/procedures/runner.js';
import { requestHandlers } from '@handspike/hub/src/requests/requests.js';
import { agentLinks } from '@handspike/hub/src/runs/links.js';
import { runPusher } from '@handspike/hub/src/runs/push.js';
import type { RunPusher } from '@handspike/hub/src/runs/push.js';
import { connectAgent } from '@handspike/service/agent-connection.js';
import type { AgentHandlers } from '@handspike/service/agent-connection.js';
import type { ConnectionData, HubConnections } from '@handspike/service/hub-connections.js';
import { issueServingCertificate, makeTrustAnchor } from '@handspike/service/hub-identity.js';
import { verifiedHub } from '@handspike/service/verified-hub.js';
import { runOpenssl } from '@handspike/testing/openssl.js';
import { processHandle } from '@loomcli/core';
import type { Host } from '@loomcli/core';

import { agentCalls } from '../connection/calls.js';
import { captureNode } from '../report/capture.js';
import {
  captureGraceMs,
  defaultCaptureBoundMs,
  defaultDriftBoundMs,
  startCheckIns,
} from '../report/check-in.js';
import type { CheckInLoop, Timers } from '../report/check-in.js';
import { driftPass } from '../report/drift.js';
import type { ReportOutcome } from '../report/hub-client.js';
import { sendReport } from '../report/hub-client.js';
import { scriptChecks } from '../report/scripts.js';
import { holdCaptureScope } from '../state/capture-scope.js';
import { prepareStateFolder } from '../state/folder.js';
import { openKeptStore } from '../state/kept.js';
import type { KeptStore } from '../state/kept.js';
import { moveAsideForConflict, openLocalLog } from '../state/log.js';
import type { LocalLog } from '../state/log.js';
import { restoreInterruptedFiles, settleRunsAtStart } from './at-start.js';
import type { RunQueueOptions, RunQueue } from './queue.js';
import { startRunQueue } from './queue.js';

// What the round trips between the real Hub and the real Agent share: the Hub over its own
// database, served over TLS on the loopback under a trust anchor of its own, with its real Agent
// connections, and the Agent with its check-in loop and run queue on a real state folder, its real
// Agent connection serving the Hub's calls, both paired, each able to stop and start
// again where it was. The Agent has no listener: every call of the Hub travels over the
// connection, and every report over HTTPS to the Hub its anchor verifies.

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

// A real host whose programs run with a plain PATH, for the local executor in a scratch home. The
// machine's own sudo never runs, whatever its rules allow. A test that needs sudo scripts it.
function scratchHost(home: string, sudo = '/usr/bin/false'): Host {
  const handle = processHandle();
  return {
    env: { HOME: home, PATH: '/usr/bin:/bin' },
    home,
    platform,
    spawn: (command, args, options) =>
      handle.spawn(command === '/usr/bin/sudo' ? sudo : command, args, {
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
 * would, and gives the Node's part. The Hub reaches the Agent only over its connection.
 */
export function pairOnHub(database: Database, pairedNode: NodeIdentity, at: string): NodePart {
  const set = pairForTest(database, pairedNode, at);
  return {
    agentCredential: set.agentCredential,
    cliCredential: set.cliCredential,
    hubCredentialSha256: set.hubCredentialSha256,
  };
}

// The Hub's clock: the real time, moved forward by `advanceClock`, so a test need not wait out the
// Agent's reporting interval.
let hubSkewMs = 0;
const hubNow = (): string => new Date(Date.now() + hubSkewMs).toISOString();

/** One call the Agent's connection read, as its `serve` gets it. */
export type AgentCall = Parameters<AgentHandlers['serve']>[0];

/** What the Agent answers a call with. */
export type AgentAnswer = Awaited<ReturnType<AgentHandlers['serve']>>;

/**
 * The Hub: its database, its real `pushRun` over its real Agent connections, and its TLS listener,
 * whose requests it can stop answering while its Agent connections stay.
 */
export type LiveHub = {
  /** The Node's part of the pairing, for a later round trip to resume. */
  readonly pairing: NodePart;
  readonly recovery: ReturnType<typeof networkRecovery>;
  checkSsh: CheckSsh;
  readonly database: Database;
  readonly pusher: RunPusher;
  /** The Hub's Agent connections, as `serve` builds them. */
  readonly links: HubConnections;
  /** The folder of the Hub's push locks. */
  readonly pushLocks: string;
  readonly push: (operations: readonly RunOperation[]) => Promise<RunIdentity>;
  /** The CLI's requests to the Hub, sent over HTTPS with the Node's CLI credential. */
  readonly cli: () => HubClient;
  readonly record: (run: RunIdentity) => RunRecord;
  /** The Hub's time, an instant in `toISOString` form. */
  readonly now: () => string;
  /** Moves the Hub's clock forward. */
  readonly advanceClock: (ms: number) => void;
  readonly origin: string;
  /**
   * The Hub answers requests with 503 until `resumeRequests`. By default its Agent
   * connections stay open for calls. Pass true to refuse new connections too.
   */
  readonly pauseRequests: (includeConnection?: boolean) => void;
  readonly resumeRequests: () => void;
  /** Cuts the Node's Agent connection from the Hub's side, as a broken network would. */
  readonly cutConnection: () => void;
  /**
   * Runs procedures as `serve` does, going on with each one left going. A second call stands for a
   * Hub that restarted: it stops the runner before it. `elapsed` is the clock its waits are measured
   * by.
   */
  readonly serveProcedures: (elapsed?: () => number) => Promise<ProcedureRunner>;
  /** Called after the Hub records each report, before the finisher's work. */
  afterReport: (() => void) | undefined;
  readonly stop: () => Promise<void>;
};

/** The Agent: its check-in loop, run queue, and Agent connection on a real state folder. */
export type LiveAgent = {
  readonly loop: CheckInLoop;
  readonly queue: RunQueue;
  readonly timers: HandTimers;
  readonly home: string;
  /** Every report the Agent sent to the Hub, in the order sent. */
  readonly sent: readonly Report[];
  /** The name of every call the Agent's connection read, in the order read. */
  readonly calls: readonly string[];
  /** The desired state the Agent keeps for drift, when the round trip keeps it. */
  readonly kept: KeptStore | undefined;
  readonly stop: () => Promise<void>;
};

export type RoundTrip = {
  readonly hub: LiveHub;
  /** The Agent as last started. */
  agent: LiveAgent;
  /** A test can lose the reply to a real report or deliver an earlier batch again. */
  onReport:
    | ((
        report: Report,
        deliver: (batch: Report) => Promise<ReportOutcome>,
      ) => Promise<ReportOutcome>)
    | undefined;
  /**
   * Stands between the Agent's connection and the Agent's real handling of each call, when set:
   * it is given the call and the real handling, and answers in its place.
   */
  onCall:
    | ((call: AgentCall, serve: (call: AgentCall) => Promise<AgentAnswer>) => Promise<AgentAnswer>)
    | undefined;
  /** Stops the Agent, which leaves its state folder and home as they are. */
  readonly stopAgent: () => Promise<void>;
  /** Stops the Hub's finisher, which `stopRoundTrip` does before it closes the database. */
  readonly stopFinisher: () => Promise<void>;
  /** Starts the Agent again on its state folder, after `stopAgent`. */
  readonly restartAgent: () => Promise<LiveAgent>;
};

export type RoundTripOptions = {
  /**
   * The pairing of an earlier round trip in the same folder, whose Hub database, Agent state and home
   * this one goes on with. Without it the Node is paired anew.
   */
  readonly resume?: NodePart;
  readonly programs?: Record<string, ScriptedProgram>;
  /** The path of a program that runs in place of the machine's sudo, which refuses by default. */
  readonly sudo?: string | undefined;
  readonly agentClock?: () => Date;
  /**
   * The formulas the Agent holds and reports, every built-in formula unless given, as an older
   * Agent that lacks a newer formula would.
   */
  readonly formulas?: ReadonlyMap<string, Formula>;
  readonly authorize?: RunQueueOptions['authorize'];
  /**
   * A checkout of the Fleet configuration. With it the Hub names each Node its capture scope and
   * finishes the apply of a Node that is behind at its reports, and the Agent captures with the
   * real capture sources, within that scope, and reports its home folder. The round trip turns
   * package inventory off in it, unless it has its own `layers/base/packages.yaml`: see
   * `withoutHostPackages`.
   */
  readonly fleet?: string;
  /**
   * With it the Agent keeps each operation's desired state in its real kept store, and each
   * check-in made while it holds no run re-checks it and reports drift, as
   * `serve` does. Without it the Agent keeps nothing and reports no drift.
   */
  readonly drift?: boolean;
  /** The Hub's wait for each call's answer, 30 seconds unless a test shortens it. */
  readonly callTimeoutMs?: number;
  /** How many times the Hub withdraws a push that got no answer at once, 3 unless given. */
  readonly withdrawAttempts?: number;
};

// The Agent captures with the real capture sources on the machine the tests run on. apt sits in
// /usr/bin whatever HOME says, so with inventory on, a Linux test machine's own packages would be
// read at every report: seconds each on a CI runner, which no round trip is about.
function withoutHostPackages(checkout: string) {
  const file = join(checkout, 'layers/base/packages.yaml');
  if (!existsSync(file)) {
    mkdirSync(join(checkout, 'layers/base'), { recursive: true });
    writeFileSync(file, 'inventory: false\n');
  }
}

export async function startRoundTrip(
  scratch: string,
  {
    authorize,
    callTimeoutMs,
    drift,
    fleet,
    withdrawAttempts,
    programs,
    sudo,
    resume,
    agentClock = () => new Date(),
    formulas = builtInFormulas,
  }: RoundTripOptions = {},
): Promise<RoundTrip> {
  if (fleet !== undefined) {
    withoutHostPackages(fleet);
  }
  // The Hub's trust anchor and a serving certificate it signed for the loopback, which the Agent
  // verifies the Hub by.
  const anchor = await makeTrustAnchor(runOpenssl);
  const serving = await issueServingCertificate({
    anchor,
    names: ['127.0.0.1'],
    run: runOpenssl,
    workFolder: mkdtempSync(join(scratch, 'certificate-')),
  });

  // What is opened so far, closed in reverse when a later step throws, so nothing leaks.
  const closers: (() => Promise<void> | void)[] = [];
  try {
    const database = openDatabase(join(scratch, 'hub.db'));
    closers.push(() => database.close());
    hubSkewMs = 0;
    const issued = resume ?? pairOnHub(database, node, hubNow());
    // As `serve` does at its start.
    holdStalePending(database, pushLockFolder(join(scratch, 'hub.db')), hubNow());
    agentConnections(database).closeAll(hubNow());
    const links = agentLinks({ database, now: hubNow, version });
    const pusher = runPusher({
      calls: links,
      database,
      now: hubNow,
      ...(callTimeoutMs === undefined ? {} : { timeoutMs: callTimeoutMs }),
      version,
      ...(withdrawAttempts === undefined ? {} : { withdrawAttempts }),
    });
    const pushLocks = pushLockFolder(join(scratch, 'hub.db'));
    const stopRecovery = new AbortController();
    closers.push(() => stopRecovery.abort());
    const recovery = networkRecovery({
      checkSsh: (...args) => hub.checkSsh(...args),
      database,
      links,
      now: hubNow,
      pushLocks,
      signal: stopRecovery.signal,
    });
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
      fleet === undefined
        ? undefined
        : fleetAnswerSource({
            checkout: fleet,
            hasOpenRootWork: (name) => hasOpenRootWork(database, name),
            warn: () => {},
          });
    const hubServe = hubApp({
      authenticate: authenticateWith(nodeCredentials(database)),
      readiness: () => undefined,
      recordReport: reportRecorder(database, hubNow),
      reportRecorded: async (reported, report) => {
        hub.afterReport?.();
        await recovery.afterReport(reported);
        if (finisher !== undefined) {
          void finisher.afterReport(reported, report);
        }
      },
      requests: requestHandlers({
        checkout: fleet,
        database,
        now: hubNow,
        pushLocks,
        pusher,
        recovery,
        warn: () => {},
      }),
      runsToEnd: runsToEnd(database),
      ...(source === undefined ? {} : { fleetAnswerFor: source }),
      version,
    });
    let procedures: ProcedureRunner | undefined;
    let paused = false;
    let pauseConnection = false;
    // The Hub's side of the Node's newest Agent connection, which `cutConnection` cuts.
    let newest: Bun.ServerWebSocket<ConnectionData> | undefined;
    const hubServer = Bun.serve<ConnectionData>({
      fetch: (request, listener) => {
        if (paused && (pauseConnection || new URL(request.url).pathname !== connectionPath)) {
          return new Response('paused', { status: 503 });
        }
        return hubServe.fetch(request, {
          upgrade: (raw: Request, data: ConnectionData) => listener.upgrade(raw, { data }),
        });
      },
      hostname: '127.0.0.1',
      port: 0,
      tls: { cert: serving.cert, key: serving.key },
      websocket: {
        ...links.websocket,
        open: (socket) => {
          newest = socket;
          void links.websocket.open?.(socket);
        },
      },
    });
    closers.push(async () => hubServer.stop(true));
    const origin = `https://127.0.0.1:${hubServer.port}`;
    const peer = verifiedHub(origin, anchor.certificate);
    const runs = runStore(database);
    const hub: LiveHub = {
      advanceClock: (ms) => {
        hubSkewMs += ms;
      },
      afterReport: undefined,
      checkSsh: async () => {
        throw new Error('No SSH login');
      },
      cli: () =>
        hubClient({ credential: issued.cliCredential, fetch: peer.fetch, origin, version }),
      cutConnection: () => {
        newest?.terminate();
      },
      database,
      links,
      now: hubNow,
      origin,
      pairing: issued,
      pauseRequests: (includeConnection = false) => {
        pauseConnection = includeConnection;
        paused = true;
      },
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
      recovery,
      resumeRequests: () => {
        paused = false;
      },
      serveProcedures: async (elapsed) => {
        await procedures?.stop();
        procedures = procedureRunner({
          checkout: fleet,
          database,
          ...(elapsed === undefined ? {} : { elapsed }),
          now: hubNow,
          pollMs: 5,
          pushLocks,
          pusher,
          version,
          warn: () => {},
        });
        procedures.resume();
        return procedures;
      },
      stop: async () => {
        await procedures?.stop();
        stopRecovery.abort();
        await hubServer.stop(true);
      },
    };

    const home = join(scratch, 'home');
    mkdirSync(home, { recursive: true });

    // Stands between the Agent's connection and its handling of each call, as `trip.onCall` sets.
    let onCall: RoundTrip['onCall'];
    let onReport: RoundTrip['onReport'];

    // Starts the Agent on its state folder: a first start opens a new log, a later one the log it
    // left. It returns once its check-in at start has reported and its Agent connection is open
    // for calls.
    const startAgent = async (): Promise<LiveAgent> => {
      const paths = prepareStateFolder(join(scratch, 'agent'), uid, platform, () => {});
      const timers = handTimers();
      const controller = new AbortController();
      let captures = 0;
      const sent: Report[] = [];
      const calls: string[] = [];
      const log = openLocalLog({ now: now(), paths, platform });
      let openLog = (): LocalLog => log;
      let kept: KeptStore | undefined;
      let connection: { readonly stop: () => void } | undefined;
      try {
        const endAtStart = settleRunsAtStart(log, now());
        const scope = holdCaptureScope({ path: paths.captureScope, platform, warn: () => {} });
        const host = scratchHost(home, sudo);
        const scripted = programs && scriptedExecutor(home, programs);
        const executor = scripted ?? localExecutor(host, new AbortController().signal);
        kept =
          drift === true
            ? openKeptStore({ now: now(), paths, platform, warn: () => {} })
            : undefined;
        const store = kept;
        await restoreInterruptedFiles({
          home,
          kept: store?.all() ?? [],
          scope: scope.current(),
          warn: () => {},
        });
        const scripts = store && scriptChecks(store);
        const instance = newInstanceIdentity();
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
              : async (signal, refresh) =>
                  captureNode({
                    executor: scripted,
                    host,
                    kept: store?.all(),
                    name: node,
                    scope: scope.current(),
                    signal,
                    updates: store && { log: openLog(), now: agentClock(), refresh, store },
                  }),
          clock: agentClock,
          completedAttempts: () => [],
          ...(store === undefined || scripts === undefined
            ? {}
            : {
                drift: {
                  pass: async (stop: AbortSignal) =>
                    driftPass(
                      {
                        clock: agentClock,
                        // As `serve` does: a pass abandoned at its bound stops its program.
                        executor: scripted ?? localExecutor(host, stop),
                        formulas,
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
          facts: () => ({
            formulas: [...formulas.values()].map(({ name, version: at }) => ({
              name,
              version: at,
            })),
            instance,
            networkHold: started.queue?.networkHold(),
            ...(fleet === undefined ? {} : { node: { home, platform } }),
            versions: { agent: version },
          }),
          intervalSeconds,
          log,
          moveAside: (old, at) => moveAsideForConflict(old, { now: at, paths, platform }),
          random: () => 0.5,
          scheduled: () => started.queue?.scheduled(),
          send: async (report, signal) => {
            sent.push(report);
            const deliver = (batch: Report) =>
              sendReport({
                credential: issued.agentCredential,
                fetch: peer.fetch,
                hubOrigin: origin,
                report: batch,
                signal,
                version,
              });
            return onReport ? onReport(report, deliver) : deliver(report);
          },
          signal: controller.signal,
          timers,
          warn: () => {},
        });
        openLog = () => loop.log();
        const queue = startRunQueue({
          network: {
            path: paths.networkHold,
            platform,
            refresh: loop.refreshState,
            timeoutMs: 5000,
          },
          ...(authorize ? { authorize } : {}),
          backupDir: () => mkdtempSync(join(scratch, 'backups-')),
          clock: agentClock,
          endAtStart,
          executor,
          formulas,
          // Without `drift`, the round trips prove the protocol and keep nothing.
          kept: store ?? { apply: () => {} },
          loop,
          scripts,
          signal: controller.signal,
        });
        started.queue = queue;
        // The Agent connection, as `serve` opens it: it serves the Hub's calls, and once it is
        // open for calls the Agent reports promptly.
        const served = agentCalls({
          instance,
          node,
          refreshInventory: async () => ((await loop.refreshPackages()) ? 1 : undefined),
          runs: queue,
          // The round trips make no update call: one is refused.
          update: {
            connectionCall: async () => ({
              body: {
                detail: 'The round trip serves no update call.',
                instance,
                outcome: 'refused',
                reason: 'malformed',
              },
              status: 422,
            }),
          },
          version,
        });
        const opened = Promise.withResolvers<void>();
        connection = connectAgent(peer, issued.agentCredential, version, {
          hubCredentialHash: issued.hubCredentialSha256,
          onOpenForCalls: () => {
            loop.reportNow();
            opened.resolve();
          },
          serve: async (call) => {
            calls.push(call.name);
            return onCall === undefined ? served(call) : onCall(call, served);
          },
        });
        const open = connection;
        const live: LiveAgent = {
          calls,
          home,
          kept: store,
          loop,
          queue,
          sent,
          stop: async () => {
            open.stop();
            controller.abort();
            await queue.idle();
            await loop.idle();
            openLog().close();
            store?.close();
          },
          timers,
        };
        // The check-in at start reports, so the Hub holds the Node's log and its Agent's version,
        // and the report its open connection brings settles too.
        await opened.promise;
        await until(() => links.openForCalls(node), 'the Hub holds the connection open for calls');
        await loop.idle();
        return live;
      } catch (error) {
        // The Agent never started, so nothing else closes the log: `live.stop` is not handed out.
        connection?.stop();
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
      get onCall() {
        return onCall;
      },
      set onCall(intercept) {
        onCall = intercept;
      },
      get onReport() {
        return onReport;
      },
      set onReport(intercept) {
        onReport = intercept;
      },
      restartAgent: async () => {
        agentRunning = true;
        trip.agent = await startAgent();
        return trip.agent;
      },
      stopAgent: async () => {
        if (agentRunning) {
          agentRunning = false;
          await trip.agent.stop();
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
