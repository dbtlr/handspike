import { once } from 'node:events';
import { chmod } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

import type { NodeIdentity } from '@handspike/api/identity.js';
import { isRepo } from '@handspike/engine/fleet/repo.js';
import type { ConnectionData } from '@handspike/service/hub-connections.js';
import { isServingName, issueServingCertificate } from '@handspike/service/hub-identity.js';
import { serveFreshCertificate } from '@handspike/service/hub-listener.js';
import { parseListen } from '@handspike/service/listen.js';
import { defaultStateFolder } from '@handspike/service/state-folder.js';
import { EX_CONFIG, EX_USAGE, FatalError } from '@loomcli/core';
import type { ActionHandler, StandardSchemaV1 } from '@loomcli/core';

import Package from '../../package.json' with { type: 'json' };
import { applyFinisher } from '../apply/finisher.js';
import { holdStalePending, pushLockFolder } from '../apply/push-lock.js';
import { hasOpenRootWork } from '../apply/standing-sudo.js';
import type { serveCommand } from '../commands/serve.js';
import { agentConnections } from '../database/agent-connections.js';
import { authenticateWith, nodeCredentials } from '../database/credentials.js';
import { inventoryRecorder } from '../database/inventory.js';
import { nodesToPairAgain } from '../database/node-list.js';
import { databaseReadiness, openDatabase } from '../database/open.js';
import { pairingRequests } from '../database/pairing-requests.js';
import { runsToEnd } from '../database/procedures.js';
import { reportRecorder } from '../database/reports.js';
import { fleetAnswerSource } from '../fleet-answer.js';
import { hubApp } from '../http/app.js';
import { inventoryRefresher } from '../inventory/refresh.js';
import { localApp } from '../local/app.js';
import { claimServeFolder, listenLocally } from '../local/listener.js';
import type { LocalListener } from '../local/listener.js';
import { networkRecovery } from '../network/recovery.js';
import { recoveryLogin } from '../network/ssh.js';
import { procedureRunner } from '../procedures/runner.js';
import { requestHandlers } from '../requests/requests.js';
import { afterOpenForCalls, agentLinks } from '../runs/links.js';
import { runPusher } from '../runs/push.js';
import { sshConnect } from '../ssh/connect.js';
import { hubTrustAnchor, opensslThrough } from '../store/trust-anchor.js';
import { buildsFolderFrom, hubBuilds } from '../update/builds.js';
import { hubUpdateRunner } from '../update/hub-runner.js';
import { operatorUpdate } from '../update/operator.js';
import { updateScheduler } from '../update/schedule.js';

// The Hub's time, an instant in `toISOString` form.
const now = (): string => new Date().toISOString();

/** The address the Hub listens on when neither `--listen` nor `HANDSPIKE_HUB_LISTEN` is given. */
export const defaultListen = '127.0.0.1:7420';

/**
 * Where the database lives when `--database` is not given: `hub.db` in the Hub's state folder,
 * `handspike-hub` under `XDG_STATE_HOME`, else under `HOME/.local/state`.
 */
export function defaultDatabasePath(env: Readonly<Record<string, string | undefined>>): string {
  return join(defaultStateFolder(env, { folder: 'handspike-hub', option: '--database' }), 'hub.db');
}

/**
 * The database a command opens: `given`, the `--database` value, read from the run's working
 * folder when relative, else `defaultDatabasePath(host.env)`.
 */
export function databasePathFrom(
  host: Readonly<{ cwd: string; env: Readonly<Record<string, string | undefined>> }>,
  given: string | undefined,
): string {
  return given === undefined ? defaultDatabasePath(host.env) : resolve(host.cwd, given);
}

/**
 * What `serve` warns at start for the Nodes it holds no Hub credential for: each was
 * paired before the store existed, or the store was reset since.
 */
export function pairAgainWarning(nodes: readonly string[]): string {
  const names = new Intl.ListFormat('en', { type: 'conjunction' }).format(nodes);
  const [it, each] = nodes.length === 1 ? ['it', 'it'] : ['them', 'each'];
  return `The Hub holds no Hub credential for ${names}: paired by a pairing bundle or before the Hub kept its credentials in the store, or before the store was reset. The Hub pushes ${it} no run until ${each} is paired again with node approve or node adopt.`;
}

/** A `--name` value: a DNS name in lower case or an IP address, which a serving certificate names. */
export const servingNameSchema: StandardSchemaV1<string, string> = {
  '~standard': {
    validate: (value) =>
      typeof value === 'string' && isServingName(value)
        ? { value }
        : {
            issues: [
              {
                message:
                  'Give each name as a DNS name in lower case, such as hub.example.com, or an IP address, such as 192.0.2.10.',
              },
            ],
          },
    vendor: 'handspike',
    version: 1,
  },
};

/** `serve` listens on a wildcard address and was given no `--name` for its serving certificate. */
export class ServingNameRequiredError extends FatalError {
  static override readonly code = 'serving-name-required';
  static override readonly exitCode = EX_USAGE;

  constructor(hostname: string) {
    super(
      `The Hub listens on ${hostname}, every address of the machine, so it cannot tell which names its serving certificate must carry. Give --name (or HANDSPIKE_HUB_NAMES) each DNS name or IP address callers reach the Hub at.`,
    );
    this.name = 'ServingNameRequiredError';
  }
}

const wildcardHosts = new Set(['0.0.0.0', '::', '0:0:0:0:0:0:0:0']);

/**
 * The names the Hub's serving certificate carries: those `given`, else the listen host
 * when it is a specific name or address, in lower case. Throws `ServingNameRequiredError` for a
 * wildcard listen host with no name given.
 */
export function servingNames(given: readonly string[] | undefined, hostname: string): string[] {
  if (given !== undefined && given.length > 0) {
    return [...new Set(given)];
  }
  const host = hostname.toLowerCase();
  if (wildcardHosts.has(host) || !isServingName(host)) {
    throw new ServingNameRequiredError(hostname);
  }
  return [host];
}

/** `--fleet` names a folder that does not hold `fleet/hosts`, so it is not a Fleet configuration checkout. */
export class FleetCheckoutError extends FatalError {
  static override readonly code = 'fleet-checkout-invalid';
  static override readonly exitCode = EX_CONFIG;

  constructor(folder: string) {
    super(
      `${folder} is not a Fleet configuration checkout: it holds no fleet/hosts folder. Give --fleet (or HANDSPIKE_HUB_FLEET) the folder that holds fleet/hosts. For serve, you can also leave it out to run without capture scopes or check-in intervals.`,
    );
    this.name = 'FleetCheckoutError';
  }
}

/**
 * The Fleet configuration checkout a command reads: `given`, the `--fleet` value, read from the
 * run's working folder when relative, or `undefined` when none is given. Throws
 * `FleetCheckoutError` for a folder that does not hold `fleet/hosts`.
 */
export async function fleetCheckoutFrom(
  host: Readonly<{ cwd: string }>,
  given: string | undefined,
): Promise<string | undefined> {
  if (given === undefined) {
    return undefined;
  }
  const folder = resolve(host.cwd, given);
  if (!isRepo(folder)) {
    throw new FleetCheckoutError(folder);
  }
  return folder;
}

/** A command that needs the Fleet configuration got no `--fleet` and no `HANDSPIKE_HUB_FLEET`. */
export class FleetRequiredError extends FatalError {
  static override readonly code = 'fleet-required';
  static override readonly exitCode = EX_CONFIG;

  constructor() {
    super(
      'This command needs the Fleet configuration. Give --fleet (or HANDSPIKE_HUB_FLEET) the folder that holds fleet/hosts.',
    );
    this.name = 'FleetRequiredError';
  }
}

/**
 * The required Fleet configuration checkout: as `fleetCheckoutFrom`, but throws
 * `FleetRequiredError` when none is given.
 */
export async function requiredFleetCheckout(
  host: Readonly<{ cwd: string }>,
  given: string | undefined,
): Promise<string> {
  const checkout = await fleetCheckoutFrom(host, given);
  if (checkout === undefined) {
    throw new FleetRequiredError();
  }
  return checkout;
}

// Resolves when the run is told to stop.
async function untilAborted(signal: AbortSignal): Promise<void> {
  if (!signal.aborted) {
    await once(signal, 'abort');
  }
}

/**
 * Opens the database, which migrates it, and then takes the lock of the `serve` folder beside it,
 * so a second Hub on the same database fails naming the lock before it listens. It
 * holds as unanswered each pending run, one whose push has no recorded
 * outcome, of a Node no live pusher holds the push lock of, serves the Hub's HTTP API over it, and stops both when
 * the run's signal aborts. It serves only TLS: it makes the Hub's trust anchor the first
 * time it serves and keeps it in the store, and serves a certificate the anchor signed for the
 * names of `--name`, or the listen host, renewing it before it runs short. It serves the
 * pairing exchange, the Agent connection, which it opens to an Agent at any version, and the build
 * download of `--builds`, records each connection as it opens, answers its first probe and closes,
 * and records every connection as closed when it starts and stops. Every call it makes to an Agent,
 * the run call, the withdrawal, the status call, the inventory refresh and the update call, travels
 * over that Agent's connection, and it sends no request to an Agent's listener. Once a
 * Node's connection is open for calls, it withdraws the Node's unanswered runs, then starts the
 * update steps if its version differs. Relative `--database` and `--fleet` paths start in the
 * working folder. With `--fleet`, the Hub supplies each Node’s capture scope and check-in
 * interval from the Fleet configuration, and finishes the apply of a Node that is behind when the Node's next report is
 * recorded, and fails at start when the folder holds no `fleet/hosts`, before it opens the
 * database. Without it the Hub names neither and finishes no apply. It serves the CLI's requests
 * over the same database, checkout, push locks, and pusher; without a checkout it
 * answers plan and apply that it has no Fleet configuration. It brings each paired Node's Agent and
 * CLI to its own version through the update steps, with the builds of `--builds` and the
 * bounds of `--update-call-bound` and `--reinstall-bound`: for a Node whose recorded report shows
 * either program at another version, or whose connection names another version, and, for every
 * Node not known to be at its version, at start, on an interval, and when its connection becomes
 * open for calls. It runs procedures, and goes on with each one a Hub that stopped left going. It
 * serves the work of `node apply`, `node update`, `node inventory --refresh` and `procedure run` on
 * a Unix socket in the `serve` folder: the operator's plan and apply, the update steps as the
 * operator's ask on the same update runner, the inventory refresh, and the start of a procedure.
 * Stopping takes no new connection, on either listener, and
 * waits for the apply work in flight, for a bound shorter than Loom's shutdown budget, letting open
 * connections finish meanwhile and for 50 ms more, then closes the rest and the database, so a
 * request that never finishes arriving cannot hold the Hub past its shutdown budget. It removes the
 * socket's file and releases the lock last.
 */
export const serveHub: ActionHandler<typeof serveCommand> = async ({
  host,
  options,
  out,
  signal,
}) => {
  const { hostname, port } = parseListen(options.listen);
  const names = servingNames(options.name, hostname);
  const databasePath = databasePathFrom(host, options.database);
  const checkout = await fleetCheckoutFrom(host, options.fleet);
  const database = openDatabase(databasePath);
  // One Hub serves a database: the lock is taken before the Hub listens anywhere, and
  // held until the database is closed. Opening the database above has already migrated it.
  let claimed;
  try {
    claimed = claimServeFolder(databasePath);
  } catch (error) {
    database.close();
    throw error;
  }
  try {
    if (options.database === undefined) {
      // The default folder is the Hub's own, but when it is the folder of the service's log,
      // `service install` creates it first under the umask, so the Hub closes it to other accounts
      // here. With XDG_STATE_HOME set, the log's folder under the home stays as the install made it.
      await chmod(dirname(databasePath), 0o700);
    }
    const unpushable = nodesToPairAgain(database);
    if (unpushable.length > 0) {
      await out.warn(pairAgainWarning(unpushable));
    }
    // A run recorded before a push that never recorded its outcome may have reached the Agent, so
    // the Hub holds it as unanswered and withdraws it before it next pushes to that Node.
    // A Node whose push lock is held has a live pusher, which records its own answer.
    const pushLocks = pushLockFolder(databasePath);
    holdStalePending(database, pushLocks, now());
    // A Hub that stopped without closing its Agent connections left them recorded as open.
    const connections = agentConnections(database);
    connections.closeAll(now());
    // Every call the Hub makes to an Agent travels over that Agent's connection, so the
    // connections come before everything that calls one.
    // What the Hub does once a Node's connection is open for calls, set once the pusher and the
    // update scheduler exist; until then it does nothing.
    const openedForCalls: { handle?: (node: NodeIdentity) => void } = {};
    const links = agentLinks({
      database,
      now,
      onOpenForCalls: (node) => openedForCalls.handle?.(node),
      version: Package.version,
    });
    const pusher = runPusher({ calls: links, database, now, version: Package.version });
    // With the Fleet configuration, the Hub finishes the apply of a Node that is behind at the
    // Node's next report.
    const finisher =
      checkout === undefined
        ? undefined
        : applyFinisher({
            checkout,
            database,
            now,
            pushLocks,
            pusher,
            version: Package.version,
            warn: (message) => {
              void out.warn(message);
            },
          });
    // The Hub brings each Node's Agent and CLI to its own version on its own: upgrading
    // the Hub is the operator's command.
    // The Hub's builds at its own version, which adoption, the steps and the build download read.
    const builds = hubBuilds(buildsFolderFrom(host, options.builds, databasePath), Package.version);
    const runner = hubUpdateRunner({
      builds,
      calls: links,
      database,
      databasePath,
      host,
      now,
      reinstallBound: options['reinstall-bound'],
      updateCallBound: options['update-call-bound'],
      version: Package.version,
    });
    const updates = updateScheduler({
      calls: links,
      database,
      runner,
      version: Package.version,
      warn: (message) => {
        void out.warn(message);
      },
    });
    // Once a Node's connection is open for calls, the Hub withdraws its unanswered runs and then
    // starts its steps when it is not at the Hub's version. Nothing of it throws into the
    // connection.
    const afterOpened = afterOpenForCalls({
      database,
      now,
      pushLocks,
      pusher,
      updates,
      warn: (message) => {
        void out.warn(message);
      },
    });
    openedForCalls.handle = (node) => {
      void afterOpened(node);
    };
    const sshFolder = join(dirname(databasePath), 'ssh');
    const recovery = networkRecovery({
      checkSsh: recoveryLogin({
        builds,
        connect: sshConnect(host),
        connectionsFolder: join(sshFolder, 'c'),
        database,
        knownHostsFile: join(sshFolder, 'known_hosts'),
        version: Package.version,
      }),
      database,
      links,
      now,
      pushLocks,
      signal,
    });
    const requests = requestHandlers({
      checkout,
      database,
      now,
      pushLocks,
      pusher,
      recovery,
      warn: (message) => {
        void out.warn(message);
      },
    });
    // The runs of procedures. One a Hub that stopped left going goes on once this one listens.
    const procedures = procedureRunner({
      checkout,
      database,
      now,
      pushLocks,
      pusher,
      version: Package.version,
      warn: (message) => {
        void out.warn(message);
      },
    });
    // The trust anchor, made the first time the Hub serves and kept in its store, signs
    // every serving certificate. Pairing requests are signed over its hash.
    const openssl = opensslThrough(host);
    const anchor = await hubTrustAnchor(database, openssl);
    const credentials = nodeCredentials(database);
    const app = hubApp({
      authenticate: authenticateWith(credentials),
      builds,
      readiness: () => databaseReadiness(database),
      recordInventory: inventoryRecorder(database, now),
      recordReport: reportRecorder(database, now),
      reportRecorded: async (node, report) => {
        try {
          await recovery.afterReport(node);
        } catch {
          if (!signal.aborted) {
            void out.warn(
              `Could not verify network recovery for ${node}. Check node activity and verify again.`,
            );
          }
        }
        if (signal.aborted) {
          return;
        }
        updates.afterReport(node, report);
        await finisher?.afterReport(node, report);
      },
      requests,
      runsToEnd: runsToEnd(database),
      ...(checkout === undefined
        ? {}
        : {
            fleetAnswerFor: fleetAnswerSource({
              checkout,
              hasOpenRootWork: (node) => hasOpenRootWork(database, node),
              warn: (message) => {
                void out.warn(message);
              },
            }),
          }),
      pairing: {
        anchor: anchor.certificate,
        now,
        requests: pairingRequests(database),
      },
      version: Package.version,
    });
    // A Hub command hands the serving Hub its work over the local socket.
    const local: LocalListener = listenLocally(
      claimed.socket,
      localApp({
        inventory: inventoryRefresher(database, links),
        requests: requests.operator,
        startProcedure: procedures.start,
        startRollback: procedures.startRollback,
        update: operatorUpdate(database, runner, Package.version),
        verify: recovery.verify,
        version: Package.version,
        warn: (message) => {
          void out.warn(message);
        },
      }).fetch,
    );
    // The listener in place; a renewal of the serving certificate replaces it on the same port.
    let server: Bun.Server<ConnectionData> | undefined;
    let listening;
    try {
      listening = await serveFreshCertificate({
        issue: () =>
          issueServingCertificate({
            anchor,
            names,
            run: openssl,
            workFolder: dirname(databasePath),
          }),
        listen: (tls, replaced) => {
          const opened = Bun.serve<ConnectionData>({
            fetch: (request, listener) =>
              app.fetch(request, {
                upgrade: (raw: Request, data: ConnectionData) => listener.upgrade(raw, { data }),
              }),
            hostname,
            port: replaced ?? port,
            tls,
            websocket: links.websocket,
          });
          server = opened;
          return { port: opened.port ?? 0, stop: async () => opened.stop(true) };
        },
        warn: (message) => {
          void out.warn(message);
        },
      });
    } catch (error) {
      await local.close();
      throw error;
    }
    updates.start();
    procedures.resume();
    try {
      const fleet = checkout === undefined ? '' : `, Fleet configuration ${checkout}`;
      await out.info(
        `Listening on ${server?.hostname ?? hostname}:${listening.port} over TLS as ${names.join(', ')}, database ${databasePath}${fleet}.`,
      );
      await untilAborted(signal);
    } finally {
      // Stop taking connections, but let the ones open finish, so a CLI apply that ends within its
      // bound gets its answer. The applies and the finisher's work in flight still write to the
      // database; each `stop` waits for its own only so long. A short wait lets the last answers
      // finish sending before every connection left is closed.
      const graceful = Promise.all([server?.stop(false), local.drain()]);
      await Promise.all([requests.stop(), finisher?.stop(), procedures.stop(), updates.stop()]);
      await Promise.race([graceful, Bun.sleep(50)]);
      await Promise.all([listening.stop(), local.close()]);
      connections.closeAll(now());
    }
  } finally {
    database.close();
    claimed.release();
  }
};
