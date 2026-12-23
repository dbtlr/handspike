import { once } from 'node:events';
import { access } from 'node:fs/promises';
import { join } from 'node:path';

import type { InstanceIdentity } from '@handspike/api/identity.js';
import { newInstanceIdentity } from '@handspike/api/identity.js';
import { nodeFactsSchema } from '@handspike/api/report.js';
import { backupDirFor } from '@handspike/engine/executor/backup.js';
import { localExecutor } from '@handspike/engine/executor/local.js';
import { recheck } from '@handspike/engine/formula/drift.js';
import { builtInFormulas, retiredFormulas } from '@handspike/engine/formulas/index.js';
import { inspectLocally } from '@handspike/engine/inventory/probe.js';
import { connectAgent } from '@handspike/service/agent-connection.js';
import { verifiedHub } from '@handspike/service/verified-hub.js';
import { FatalError } from '@loomcli/core';
import type { ActionHandler, Host } from '@loomcli/core';

import Package from '../../package.json' with { type: 'json' };
import type { serveCommand } from '../commands/serve.js';
import { agentCalls } from '../connection/calls.js';
import { agentApp } from '../http/app.js';
import { daemonPath } from '../launch-daemon/plist.js';
import { captureNode } from '../report/capture.js';
import { realTimers, startCheckIns } from '../report/check-in.js';
import type { CheckInLoop } from '../report/check-in.js';
import { driftPass } from '../report/drift.js';
import { sendReport } from '../report/hub-client.js';
import { inventoryPublisher } from '../report/inventory.js';
import type { InventoryPublisher } from '../report/inventory.js';
import { scriptChecks } from '../report/scripts.js';
import { restoreInterruptedFiles, settleRunsAtStart } from '../runs/at-start.js';
import { startRunQueue } from '../runs/queue.js';
import type { RunQueue } from '../runs/queue.js';
import {
  LoginSessionBesideDaemonError,
  NoUserIdsError,
  loginSessionUnit,
  parseAgentListen,
  RunsAsRootError,
  unitMarkerVariable,
} from '../serve-rules.js';
import { serviceLabel } from '../service.js';
import { holdCaptureScope } from '../state/capture-scope.js';
import { holdCheckInInterval } from '../state/check-in-interval.js';
import { pairingOf, readCredentials } from '../state/credentials.js';
import type { Pairing } from '../state/credentials.js';
import {
  lockStateFolder,
  prepareStateFolder,
  removeLeftovers,
  stateFolderFrom,
} from '../state/folder.js';
import type { AgentStatePaths, StateLock } from '../state/folder.js';
import {
  buildTargetOf,
  ownBinaryOf,
  readCliVersion,
  readInstalledVersions,
} from '../state/installed-programs.js';
import { openKeptStore } from '../state/kept.js';
import type { KeptStore } from '../state/kept.js';
import { moveAsideForConflict, openLocalLog } from '../state/log.js';
import type { LocalLog } from '../state/log.js';
import { readUpdateRecord, settleAtStart } from '../state/update-record.js';
import type { InstalledVersions } from '../state/update-record.js';
import { hubDownload } from '../update/download.js';
import { startUpdater } from '../update/updater.js';
import type { Updater } from '../update/updater.js';

/**
 * Serves the Agent until the run's signal aborts, in the Hub's shape (`apps/hub/src/actions/serve.ts`),
 * in this order, so nothing in the state folder is read or changed before the folder is checked and
 * locked:
 *
 * 1. Refuses to run as root, user ID 0, with `RunsAsRootError`.
 * 2. Refuses with `LoginSessionBesideDaemonError` when the login-session agent started it, its
 *    environment setting `HANDSPIKE_AGENT_UNIT=login-session`, and the LaunchDaemon's file,
 *    `daemonPath(serviceLabel)`, exists. That file is root's and readable by every account, outside
 *    the account's home.
 * 3. Parses `--listen` with `parseAgentListen` of `../serve-rules.ts`, so an address that is not
 *    host:port, or is not a loopback address, fails before anything is touched.
 * 4. Resolves the state folder: `--state` against the run's working folder, else
 *    `defaultAgentStateFolder(host.env)` of `../service.js`.
 * 5. Makes and checks it with `prepareStateFolder`: refused when another account could replace it
 *    or a folder above it, or when it is not the Agent's own, and set to mode 0700. Every later step
 *    uses the paths it returns, built from the folder's resolved path.
 * 6. Takes the folder's lock with `lockStateFolder`, so a second Agent fails here and touches
 *    nothing. The lock is held until the process ends.
 * 7. Removes leftover temporary files with `removeLeftovers`.
 * 8. Reads the credential store, so an unreadable store stops the start before the log is opened or
 *    anything is moved aside. The pairing it holds, or none, decides which Hub credential the
 *    Agent accepts until it stops: pairing again takes effect at the next start. A store
 *    without the Hub's trust anchor or with a plain HTTP origin holds no pairing.
 * 9. Settles the update record with `settleAtStart`, which clears `incoming/` and `staged/` and
 *    says whether an attempt completed now. The versions it compares come from
 *    `readInstalledVersions`: the Agent's own binary and the file named `handspike` beside it are
 *    each asked for their version, and the CLI's version goes into every report.
 * 10. Opens the state-shift log with `openLocalLog`, which may move an unreadable or later log aside
 *     and start a new one with a new log identity.
 * 11. Picks a new instance identity for this process.
 * 11a. When paired, verifies the Hub by the pairing's trust anchor with `verifiedHub`, through
 *     which every call to the Hub goes, never the global `fetch`. Then opens the desired state the
 *     Agent keeps for drift with `openKeptStore` (`../state/kept.ts`), which may move a store it
 *     cannot read aside, with a warning, and start it empty.
 * 12. When paired, `settleRunsAtStart` interrupts unfinished independent attempts and ends held runs:
 *     each operation whose last entry is `working` fails as interrupted, and each with
 *     no entry is skipped. Then it starts the check-in loop of `../report/check-in.ts` at the
 *     check-in interval kept in `check-in-interval.json` (`../state/check-in-interval.ts`), or at
 *     `--check-in-interval` when it keeps none or cannot use the file, which is a warning. Every
 *     recorded answer that names an interval has the loop keep it, or drop it on `null`; one that
 *     changes the interval it runs at also replaces the wait under way and sends a prompt report.
 *     The loop checks in at once, and in the same turn the run queue of
 *     `../runs/queue.ts`, which appends those runs' `ended` entries once the capture of that
 *     check-in has logged what it found, and then works the runs the Hub pushes. The loop reports
 *     promptly too when step 9 completed an attempt now. Before it starts, the Agent
 *     loads the capture scope kept in `capture-scope.json` (`../state/capture-scope.ts`), a file it
 *     cannot use being a warning and a scope never given. `restoreInterruptedFiles` then puts back
 *     each file that a crash left aside in the middle of its removal. Every capture uses the scope held, and a
 *     recorded answer that names another one has the loop keep it and check in again.
 *     Each check-in made while no run is held re-checks the kept desired state through the
 *     executor runs use, and its report carries the drift snapshot; each operation that
 *     ends keeps what it reached there first. An unpaired Agent never checks in and serves no run.
 *     Each report that fails or is refused is one warning line naming why, never a credential.
 *     Then it starts the Updater of `../update/updater.ts`, which answers the update call
 *     from the versions of step 9, with the CLI's as last read, asks the CLI again
 *     through the same `readCliVersion` after it puts the CLI alone in place, and downloads the
 *     binaries the call stages from the paired Hub with `hubDownload`. Last, it opens the Agent connection with
 *     `connectAgent`, which serves the Hub's calls with `agentCalls` of `../connection/calls.ts`
 *     until the Agent stops, and has the loop report promptly, without capturing, each
 *     time a connection is open for calls. An unpaired Agent opens none.
 * 13. Serves `agentApp` with `Bun.serve`: health and nothing else, every call of the Hub coming
 *     over the Agent connection. It says on one line the address, the state folder, the
 *     Node it is paired as or that it is not paired, the instance identity, and the log identity,
 *     adding where an old log was moved when it was. The line names no credential.
 * 14. On abort, closes the Agent connection, which gives up the calls it is serving, stops the
 *     check-in loop and the run queue and waits for what they run, the
 *     operation that is working included, which finishes and is logged, and for a CLI
 *     the update call is putting in place alone, then stops the
 *     server, closing every open connection at once, then closes the log, which a conflict may have
 *     replaced, and the kept desired state, and releases the lock. The runs left held are ended at the next start.
 * 15. When the check-in loop ends because it could not move its log aside for a conflict, or
 *     because an entry could not be appended to the log or the desired state could not be kept
 *     (a capture's logging, a run's entries, a push's or withdrawal's, which then answers 503),
 *     stops as in step 14 and throws `CheckInsEndedError`, so the service manager starts the Agent
 *     again: step 10 opens or recovers the log, and step 12 ends the runs left unended. A log
 *     that failed as corrupt is moved aside at step 10, and its runs are not ended there; the Hub
 *     records them as lost. Every unit the Agent installs restarts it when it exits.
 * 16. When an update call stages the Agent's own binary, stops on purpose as in step 14 once the
 *     call's answer has gone out on the Agent connection, the
 *     operation that is working finishing first, then puts the staged set in place with
 *     `placeForRestart`, the CLI before the Agent, each file renamed into place, and exits with
 *     status 0. Every unit the Agent installs restarts it on any exit: the systemd user unit with
 *     `Restart=always`, and the LaunchDaemon and the login-session agent with `KeepAlive` true. The
 *     next start's step 9 completes the attempt when both programs state its version, and discards
 *     it otherwise; step 12 ends the runs left held.
 */
export const serveAgent: ActionHandler<typeof serveCommand> = async ({
  host,
  options,
  out,
  signal,
}) => {
  const optionSeconds = options['check-in-interval'];
  const uid = runningAccount(host);
  if (host.env[unitMarkerVariable] === loginSessionUnit && (await daemonInstalled())) {
    throw new LoginSessionBesideDaemonError();
  }
  const { hostname, port } = parseAgentListen(options.listen);
  const folder = stateFolderFrom(host, options.state, 'default');
  const platform = statePlatform(host.platform);
  const { lock, paths } = await takeStateFolder({
    folder,
    platform,
    uid,
    warn: (message) => out.warn(message),
  });
  let log: LocalLog | undefined;
  let checkIns: CheckInLoop | undefined;
  let inventory: InventoryPublisher | undefined;
  let runs: RunQueue | undefined;
  let kept: KeptStore | undefined;
  let update: Updater | undefined;
  let connection: { readonly stop: () => void } | undefined;
  // Resolved when an update call staged the Agent's own binary, so the Agent stops to restart.
  const restart = Promise.withResolvers<'restart'>();
  const openLog = (): LocalLog | undefined => checkIns?.log() ?? log;
  // Stops the check-in loop and the run queue on abort, or when `serve` ends for another cause.
  const halt = new AbortController();
  const running = AbortSignal.any([signal, halt.signal]);
  // Stops the loop and the queue and waits for what they run, and for a CLI being put in place.
  const stopWork = async (): Promise<void> => {
    halt.abort();
    connection?.stop();
    await checkIns?.idle();
    await inventory?.idle();
    await runs?.idle();
    await update?.idle();
  };
  try {
    const pairing = pairingOf(readCredentials(paths.credentials));
    const installed = await readInstalledVersions(host, Package.version);
    const { completedNow } = settleAtStart(paths, installed, platform);
    const now = new Date().toISOString();
    const opened = openLocalLog({ now, paths, platform });
    log = opened;
    const instance = newInstanceIdentity();
    if (pairing !== undefined) {
      // The Hub of the pairing, verified by its anchor on every call.
      const hub = verifiedHub(pairing.hubOrigin, pairing.hubAnchor);
      const endAtStart = settleRunsAtStart(opened, now);
      const warn = (message: string): void => {
        void out.warn(message);
      };
      // The capture scope the Hub last gave the Agent, which every capture uses.
      const scope = holdCaptureScope({ path: paths.captureScope, platform, warn });
      // The check-in interval the Hub last gave the Agent, run at in place of the option's.
      const interval = holdCheckInInterval({
        optionSeconds,
        path: paths.checkInInterval,
        platform,
        warn,
      });
      const store = openKeptStore({ now, paths, platform, warn });
      kept = store;
      await restoreInterruptedFiles({
        home: host.home,
        kept: store.all(),
        scope: scope.current(),
        warn,
      });
      const scripts = scriptChecks(store);
      // The runs' executor, never cancelled: when the Agent stops, the program call that is working
      // finishes.
      const executor = localExecutor(host, new AbortController().signal);
      // The facts each report names; the CLI's version is asked again at each check-in.
      const facts = reportFacts(instance, host, installed, warn);
      let cli = installed.cli;
      // Each read of the CLI's version takes a number and gives its caller what it read. It sets
      // `cli` only when no read started after it has set it already, so a check-in that asked the
      // old CLI never overwrites what a placement read after.
      let cliReads = 0;
      let cliPublished = 0;
      const readCli = async (): Promise<string | undefined> => {
        cliReads += 1;
        const mine = cliReads;
        const read = await readCliVersion(host);
        if (mine > cliPublished) {
          cliPublished = mine;
          cli = read;
        }
        return read;
      };
      inventory = inventoryPublisher({
        ...hubOf(pairing, hub),
        inspect: async (stop) => {
          const checks = scope.current();
          return inspectLocally(
            localExecutor(host, stop),
            checks?.needsFacts ?? [],
            checks?.passwordlessSudo,
            checks?.fullPasswordlessSudo,
          );
        },
        path: paths.inventorySequence,
        platform,
        signal: running,
        warn,
      });
      checkIns = startCheckIns({
        adoptCaptureScope: scope.adopt,
        adoptCheckInInterval: interval.adopt,
        capture: async (stop, refresh) => {
          // A change of scope asks for a check-in too. No report waits on inspection.
          if (!refresh) {
            void inventory?.refresh();
          }
          // A CLI placed or replaced while the Agent runs reaches the next report.
          await readCli();
          return captureNode({
            host,
            kept: store.all(),
            name: pairing.node,
            scope: scope.current(),
            signal: stop,
            updates: { log: openLog()!, now: new Date(), refresh, store },
          });
        },
        clock: () => new Date(),
        completedAttempts: () => readUpdateRecord(paths.update).completed,
        drift: {
          // Each pass runs its programs under its own signal, so a pass the loop abandons at its
          // bound stops the program it is waiting on, and the next pass can run.
          pass: async (stop) =>
            driftPass(
              {
                clock: () => new Date(),
                executor: localExecutor(host, stop),
                formulas: builtInFormulas,
                recheck,
                retired: retiredFormulas,
                store,
              },
              stop,
            ),
          runsHeld: () => runs?.held() ?? 0,
          scripts: scripts.capture,
        },
        facts: () => ({ ...withCli(facts, cli), networkHold: runs?.networkHold() }),
        intervalSeconds: interval.current(),
        log: opened,
        moveAside: (old, at) => moveAsideForConflict(old, { now: at, paths, platform }),
        random: Math.random,
        scheduled: () => runs?.scheduled(),
        send: async (report, stop) => sendReport({ ...hubOf(pairing, hub), report, signal: stop }),
        signal: running,
        timers: realTimers,
        warn,
      });
      runs = startRunQueue({
        backupDir: () => backupDirFor(host.home, new Date()),
        clock: () => new Date(),
        endAtStart,
        executor,
        formulas: builtInFormulas,
        kept: store,
        loop: checkIns,
        network: {
          node: pairing.node,
          path: paths.networkHold,
          platform,
          refresh: checkIns.refreshState,
        },
        scripts,
        signal: running,
      });
      if (completedNow) {
        checkIns.reportNow();
      }
      const loop = checkIns;
      const queue = runs;
      const publisher = inventory;
      update = startUpdater({
        // The binaries of an update call on the Agent connection come from the paired Hub.
        download: hubDownload(hubOf(pairing, hub)),
        instance,
        ownBinary: ownBinaryOf(host),
        paths,
        platform,
        // Through the same CLI version every check-in reads again and every report names.
        refreshCliVersion: async () => readCli(),
        reportNow: () => loop.reportNow(),
        // The Updater asks for the restart as it answers the call. The answer goes out on the Agent
        // connection in the same turn, and stopping terminates that connection, so the restart
        // waits for the next turn: the Hub gets its answer before the Agent stops.
        restart: () => {
          setTimeout(() => restart.resolve('restart'), 0);
        },
        target: buildTargetOf(host),
        versions: () => ({ ...installed, cli }),
        warn,
      });
      // The Agent connection, open while the Agent serves: it serves the
      // Hub's calls, and once it is open for calls the Agent reports promptly.
      connection = connectAgent(hub, pairing.agentCredential, Package.version, {
        hubCredentialHash: pairing.hubCredentialSha256,
        onOpenForCalls: () => loop.reportNow(),
        serve: agentCalls({
          instance,
          node: pairing.node,
          refreshInventory: async () => {
            const [sequence, reported] = await Promise.all([
              publisher.refresh(),
              scope.current()?.packages ? loop.refreshPackages() : true,
            ]);
            return reported ? sequence : undefined;
          },
          runs: queue,
          update,
          version: Package.version,
        }),
      });
    }
    const app = agentApp({
      readiness: () => (checkIns?.log() ?? opened).readiness(),
      version: Package.version,
    });
    const server = Bun.serve({ fetch: app.fetch, hostname, port });
    try {
      const { identity } = opened;
      const moved =
        identity.createdAt === now && identity.origin.kind !== 'first-start'
          ? `, the old log moved to ${join(paths.movedAside, identity.origin.movedAside)}`
          : '';
      const paired = pairing === undefined ? 'not paired' : `Node ${pairing.node}`;
      await out.info(
        `Listening on ${server.hostname}:${server.port}, state folder ${paths.folder}, ${paired}, instance ${instance}, log ${identity.identity}${moved}.`,
      );
      const ended = await Promise.race([
        untilAborted(signal).then(() => 'aborted' as const),
        restart.promise,
        ...(checkIns === undefined ? [] : [checkIns.failure]),
      ]);
      await stopWork();
      if (ended instanceof Error) {
        throw new CheckInsEndedError(ended);
      }
      if (ended === 'restart' && update !== undefined) {
        await update.placeForRestart();
        await out.info(
          'The Agent stops to start again with the binaries the update call staged; its service manager starts it.',
        );
      }
    } finally {
      await server.stop(true);
    }
  } finally {
    try {
      await stopWork();
    } finally {
      try {
        openLog()?.close();
        kept?.close();
      } finally {
        lock.release();
      }
    }
  }
};

/**
 * The check-in loop ended because the Agent could not move its log aside for a conflict, append an
 * entry to its log, or keep its desired state, so `serve` exits for its service manager to start
 * it again (step 15).
 */
export class CheckInsEndedError extends FatalError {
  static override readonly code = 'check-ins-ended';

  constructor(failure: Error) {
    super(`${failure.message}. The Agent stops, to start again and recover its log.`, {
      cause: failure,
    });
    this.name = 'CheckInsEndedError';
  }
}

/**
 * The facts each report names: its instance identity, the Node's home folder and platform, the
 * Agent's version, and every built-in formula at its version, which hold while this process runs,
 * and the CLI's version as read at start, which `withCli` replaces with the one read at each
 * check-in. The CLI's version and the Agent's build target are left out when unknown. When the
 * runtime names no home folder `nodeFactsSchema` accepts, the Node's facts are left out, with one
 * warning, so the Agent still reports.
 */
export function reportFacts(
  instance: InstanceIdentity,
  host: Pick<Host, 'home' | 'platform' | 'release'>,
  installed: Pick<InstalledVersions, 'cli'>,
  warn: (message: string) => void,
) {
  const node = nodeFactsSchema.safeParse({ home: host.home, platform: host.platform });
  const target = buildTargetOf(host);
  if (!node.success) {
    warn(
      `The Agent reports no home folder or platform for its Node, since its runtime names no absolute home folder (${JSON.stringify(host.home)}).`,
    );
  }
  return {
    formulas: [...builtInFormulas.values()].map(({ name, version }) => ({ name, version })),
    instance,
    ...(node.success ? { node: node.data } : {}),
    versions: {
      agent: Package.version,
      ...(installed.cli === undefined ? {} : { cli: installed.cli }),
      ...(target === undefined ? {} : { target }),
    },
  };
}

/** `facts` naming `cli` as the CLI's version, or no CLI version when it is unknown. */
export function withCli(facts: ReturnType<typeof reportFacts>, cli: string | undefined) {
  const { cli: _old, ...versions } = facts.versions;
  return { ...facts, versions: cli === undefined ? versions : { ...versions, cli } };
}

// Where and as whom the Agent reports: the pairing's Hub origin and Agent credential, through a
// `fetch` that accepts only a Hub the pairing's anchor verifies, never the
// global one.
function hubOf(pairing: Pairing, hub: ReturnType<typeof verifiedHub>) {
  return {
    credential: pairing.agentCredential,
    fetch: hub.fetch,
    hubOrigin: pairing.hubOrigin,
    version: Package.version,
  };
}

// Whether the LaunchDaemon's file exists. It is root's and outside the account's home.
async function daemonInstalled(): Promise<boolean> {
  try {
    await access(daemonPath(serviceLabel));
    return true;
  } catch {
    return false;
  }
}

// Resolves when the run is told to stop.
async function untilAborted(signal: AbortSignal): Promise<void> {
  if (!signal.aborted) {
    await once(signal, 'abort');
  }
}

/**
 * The user ID the Agent runs as, from the run's host. Throws `RunsAsRootError` for root, user ID 0,
 * and `NoUserIdsError` on a system without user IDs, where the Agent cannot check its state folder's
 * owner.
 */
export function runningAccount(host: Pick<Host, 'uid'>): number {
  if (host.uid === undefined) {
    throw new NoUserIdsError();
  }
  if (host.uid === 0) {
    throw new RunsAsRootError();
  }
  return host.uid;
}

/**
 * The platform as the state code takes it. That code tells only darwin, whose flush to the media
 * differs, apart from the rest, which all flush with `fsync`.
 */
export function statePlatform(platform: string): NodeJS.Platform {
  return platform === 'darwin' ? 'darwin' : 'linux';
}

/**
 * Makes, checks, and locks the state folder, then removes the temporary files a crash left: steps
 * 5 to 7 of `serveAgent`, which `expect-attempt` takes too. Logs a warning for each folder above it
 * the check closed. The caller releases the lock.
 */
export async function takeStateFolder({
  folder,
  platform,
  uid,
  warn,
}: {
  readonly folder: string;
  readonly platform: NodeJS.Platform;
  readonly uid: number;
  readonly warn: (message: string) => Promise<void>;
}): Promise<{ readonly paths: AgentStatePaths; readonly lock: StateLock }> {
  const warnings: string[] = [];
  const paths = prepareStateFolder(folder, uid, platform, (message) => warnings.push(message));
  await Promise.all(warnings.map(async (warning) => warn(warning)));
  const lock = lockStateFolder(paths);
  try {
    removeLeftovers(paths);
  } catch (error) {
    lock.release();
    throw error;
  }
  return { lock, paths };
}
