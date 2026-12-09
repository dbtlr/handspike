import type { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { credentialHash } from '@handspike/api/credential.js';
import { newRunIdentity } from '@handspike/api/identity.js';
import type { RunIdentity } from '@handspike/api/identity.js';
import { writePairingBundle } from '@handspike/api/pairing.js';
import type { Executor } from '@handspike/engine/executor/executor.js';
import { resolvePath } from '@handspike/engine/executor/executor.js';
import { childPath } from '@handspike/engine/executor/path.js';
import type { Formula } from '@handspike/engine/formula/formula.js';
import { readAgentStore } from '@handspike/engine/formulas/adoption/pairing.js';
import type { AgentStore } from '@handspike/engine/formulas/adoption/pairing.js';
import { agentStateUnderHome } from '@handspike/service/state-folder.js';
import { EX_DATAERR, FatalError } from '@loomcli/core';

import { newCredentialSet, nodeCredentials } from '../database/credentials.js';
import type {
  CredentialSet,
  NodeCredentials,
  PairingHashes,
  PlannedPairing,
} from '../database/credentials.js';
import { hubRunStore } from '../database/hub-runs.js';
import type { HubLogin, HubOperation, HubRunRecord } from '../database/hub-runs.js';
import { sshRoutes } from '../database/ssh-routes.js';
import { updateStore } from '../database/updates.js';
import type { SshAccount, SshConnect, SshConnection } from '../ssh/connection.js';
import {
  knownHostsName,
  normalHostKey,
  pinnedKeys,
  readKnownHosts,
  sameKeys,
} from '../ssh/known-hosts.js';
import { canonicalIdentity } from '../ssh/options.js';
import type { Builds } from '../update/builds.js';
import { carryOutHubRun } from './carry-out.js';
import type { HubRunStep } from './carry-out.js';
import { hubAccount } from './declaration.js';
import type { Declaration } from './declaration.js';
import type { HubKey } from './hub-key.js';

// Adoption (ADR-0033's changelog of 2026-12-02): the run that makes a machine a Node, which the Hub
// carries out itself over SSH (ADR-0044's section on such runs). It sets up the Hub's own access
// through the bootstrap login, checks it with a new login by the Hub's key, and installs and pairs
// the Agent through that login. Each operation is a formula through the executor of the account it
// names; the run is recorded before any connection opens.

/** Where the Agent's binary goes in the account it manages, where its update call replaces it. */
export const agentBinaryPath = '~/.local/bin/handspike-agent';

/**
 * Where the Node's CLI goes: the file named `handspike` beside the Agent's own binary (ADR-0041),
 * which the update call and the reinstall of ADR-0040 step 2 place. Nothing puts it on `PATH`.
 */
export const cliBinaryPath = '~/.local/bin/handspike';

/** What adoption needs from the Hub around it. */
export type AdoptionContext = {
  readonly database: Database;
  readonly connect: SshConnect;
  readonly formulas: ReadonlyMap<string, Formula>;
  readonly hubKey: HubKey;
  /** The Hub's known-hosts file. */
  readonly knownHostsFile: string;
  /** A folder of the Hub's alone, in which each connection gets a folder of its own. */
  readonly connectionsFolder: string;
  /** The Hub's version, which the far `executor` command must answer with. */
  readonly version: string;
  /** The Hub's builds at its version, of which adoption places the Agent's for the machine. */
  readonly builds: Builds;
  readonly now: () => string;
};

/** Why adoption refused to start, before it recorded a run or opened a connection. */
export class AdoptionRefusedError extends FatalError {
  static override readonly code = 'adoption-refused';
  static override readonly exitCode = EX_DATAERR;

  constructor(message: string) {
    super(message);
    this.name = 'AdoptionRefusedError';
  }
}

/** The two logins an adoption opens: the bootstrap credential's, then the Hub's key's. */
type Logins = {
  executor: (login: HubLogin, as: SshAccount) => Promise<Executor>;
  /** The connection the Hub's key logs in by, opened when first needed. */
  hubConnection: () => Promise<SshConnection>;
  closeBootstrap: () => Promise<void>;
  closeAll: () => Promise<void>;
};

/**
 * Carries out the adoption run for the declared machine and resolves with its record. Refuses,
 * with `AdoptionRefusedError` and before anything is recorded, a Node the Hub reaches by another
 * SSH route, and a machine whose route is another Node's. The caller holds the Node's and the
 * machine's locks and has ended any stopped run of the Node.
 */
export async function adopt(
  context: AdoptionContext,
  declaration: Declaration,
  run: RunIdentity = newRunIdentity(),
): Promise<HubRunRecord> {
  const address = machineAddress(declaration);
  const routes = sshRoutes(context.database);
  const route = { account: hubAccount, address, port: declaration.port };
  const held = routes.get(declaration.node);
  if (held !== undefined && (held.address !== route.address || held.port !== route.port)) {
    throw new AdoptionRefusedError(
      `The Hub reaches ${declaration.node} at ${held.address}:${String(held.port)}, not ${route.address}:${String(route.port)}. Changing a Node's SSH route is an action of its own, which is not built yet.`,
    );
  }
  const other = routes.nodeAt(route.address, route.port);
  if (other !== undefined && other !== declaration.node) {
    throw new AdoptionRefusedError(
      `The Hub reaches ${other} at ${route.address}:${String(route.port)}, so that machine cannot become ${declaration.node} too.`,
    );
  }
  // One machine by another name: its host keys are pinned already, under another Node's route.
  const pinned = await readKnownHosts(context.knownHostsFile);
  const declared = new Set(declaration.hostKeys.map(normalHostKey));
  for (const each of routes.all()) {
    const keys = pinnedKeys(pinned, knownHostsName(each.address, each.port));
    if (each.node !== declaration.node && keys.some((key) => declared.has(key))) {
      throw new AdoptionRefusedError(
        `The declared host keys are those the Hub pinned for ${each.node} at ${each.address}:${String(each.port)}, so that machine cannot become ${declaration.node} too.`,
      );
    }
  }

  const secrets = [declaration.bootstrap.password];
  const pinnedAs = knownHostsName(address, declaration.port);
  const logins = openLogins(context, declaration, address, async () => {
    // Only a pin of the declared keys is this declaration's: a pin of other keys was refused.
    const pins = pinnedKeys(await readKnownHosts(context.knownHostsFile), pinnedAs);
    if (pins.length > 0 && sameKeys(pins, declaration.hostKeys.map(normalHostKey))) {
      routes.record(declaration.node, route, context.now());
    }
  });
  const steps = adoptionSteps(context, declaration, address, logins, secrets);
  try {
    return await carryOutHubRun(
      {
        backupStamp: `adoption-${run}`,
        formulas: context.formulas,
        now: context.now,
        secrets: () => secrets,
        store: hubRunStore(context.database),
      },
      declaration.node,
      run,
      steps,
    );
  } finally {
    await logins.closeAll();
  }
}

/**
 * The folder of the adoption locks, beside the Hub's database: one per Node, `<node>.lock`, and one
 * per machine, `machineLockName`. `node adopt` and the reinstall of ADR-0040's step 2 both take
 * them, so the Hub carries out one run at a time on a machine (ADR-0044).
 */
export const adoptionLockFolder = (databasePath: string): string =>
  join(dirname(databasePath), 'adoption');

/**
 * The name of a machine's lock file in the adoption folder: the SHA-256 of its canonical address
 * and port, so it is one per machine and short for any address, behind a `@` that no Node identity
 * holds, so it is never a Node's lock file.
 */
export function machineLockName(address: string, port: number): string {
  const digest = new Bun.CryptoHasher('sha256').update(`${address}:${String(port)}`).digest('hex');
  return `machine@${digest}.lock`;
}

/**
 * The declared address as the Hub pins and records it (`canonicalIdentity`). Throws
 * `AdoptionRefusedError` for one `ssh` could read as another destination.
 */
export function machineAddress(declaration: Pick<Declaration, 'address'>): string {
  try {
    return canonicalIdentity(declaration.address);
  } catch (error) {
    throw new AdoptionRefusedError(error instanceof Error ? error.message : String(error));
  }
}

// The connections of one adoption, each opened when an operation first needs it. A first contact
// can pin the machine's keys whether or not the connection then opens, so after every attempt
// `contacted` records the route when the Hub's known-hosts file holds a pin for the machine.
function openLogins(
  context: AdoptionContext,
  declaration: Declaration,
  address: string,
  contacted: () => Promise<void>,
): Logins {
  const machine = { hostKeys: declaration.hostKeys, identity: address, port: declaration.port };
  const connections = new Map<HubLogin, Promise<SshConnection>>();
  const executors = new Map<string, Promise<Executor>>();

  // Opens a new connection with the login, checking the machine runs the declared system.
  const openConnection = async (login: HubLogin): Promise<SshConnection> => {
    const folder = join(context.connectionsFolder, randomUUID());
    await mkdir(context.connectionsFolder, { mode: 0o700, recursive: true });
    let opened: SshConnection | undefined;
    try {
      opened = await context.connect(
        machine,
        login === 'bootstrap'
          ? declaration.bootstrap
          : { account: hubAccount, keyFile: context.hubKey.keyFile },
        {
          build: (buildTarget) => context.builds.present('agent', buildTarget),
          folder,
          knownHostsFile: context.knownHostsFile,
          version: context.version,
        },
      );
    } finally {
      try {
        await contacted();
      } catch (error) {
        // The route could not be recorded: close what opened, so no SSH master outlives the run.
        await opened?.close();
        // oxlint-disable-next-line no-unsafe-finally -- the route's error is the run's failure.
        throw error;
      }
    }
    // The machine's build target, which the update call's binaries are chosen by (ADR-0041).
    updateStore(context.database).recordTarget(
      declaration.node,
      opened.target,
      'ssh',
      context.now(),
    );
    const system = opened.target.startsWith('darwin-') ? 'macos' : 'linux';
    if (system !== declaration.system) {
      await opened.close();
      throw new Error(
        `The machine runs ${system} (build target ${opened.target}), but the declaration says ${declaration.system}.`,
      );
    }
    return opened;
  };

  const connection = (login: HubLogin): Promise<SshConnection> => {
    const held = connections.get(login);
    if (held !== undefined) {
      return held;
    }
    const opening = (async () => {
      try {
        return await openConnection(login);
      } catch (error) {
        // A failed open is not kept, so a later operation can try again.
        connections.delete(login);
        throw error;
      }
    })();
    connections.set(login, opening);
    return opening;
  };

  const closeOne = async (login: HubLogin): Promise<void> => {
    const open = connections.get(login);
    connections.delete(login);
    for (const key of [...executors.keys()].filter((each) => each.startsWith(`${login}:`))) {
      executors.delete(key);
    }
    if (open === undefined) {
      return;
    }
    try {
      const opened = await open;
      await opened.close();
    } catch {
      // A connection that never opened has nothing to close; its operation recorded why.
    }
  };

  return {
    closeAll: async () => {
      await closeOne('bootstrap');
      await closeOne('hub');
    },
    closeBootstrap: async () => closeOne('bootstrap'),
    executor: async (login, as) => {
      const key = `${login}:${typeof as === 'string' ? as : `account:${as.account}`}`;
      const held = executors.get(key);
      if (held !== undefined) {
        return held;
      }
      const opening = (async () => {
        try {
          const opened = await connection(login);
          return await opened.executor(as);
        } catch (error) {
          // A failed open is not kept, so a later operation can try again.
          executors.delete(key);
          throw error;
        }
      })();
      executors.set(key, opening);
      return opening;
    },
    hubConnection: async () => connection('hub'),
  };
}

// The adoption's operations, in order. Each requires the one before it that it depends on, and the
// access operations are attended (ADR-0010), so a failure among them stops the run.
function adoptionSteps(
  context: AdoptionContext,
  declaration: Declaration,
  address: string,
  logins: Logins,
  secrets: string[],
): HubRunStep[] {
  const managed = { account: declaration.account };
  const hub = { account: hubAccount };
  const version = (formula: string): number => {
    const held = context.formulas.get(formula);
    if (held === undefined) {
      throw new Error(`The Hub holds no formula ${formula}.`);
    }
    return held.version;
  };
  const meta = (
    formula: string,
    subject: string,
    login: HubLogin,
    account: string,
    requires: readonly string[],
    marks: { attended?: boolean; barrier?: boolean } = {},
  ): HubOperation => ({
    account,
    attended: marks.attended ?? false,
    barrier: marks.barrier ?? false,
    formula,
    formulaVersion: version(formula),
    login,
    operation: `${formula}:${subject}`,
    requires,
  });
  const listenHost = address.includes(':') ? `[${address}]` : address;
  const listen = `${listenHost}:${String(declaration.agentPort)}`;
  const agentOrigin = `http://${listen}`;

  const account = meta('access.account', hubAccount, 'bootstrap', 'root', [], { attended: true });
  const keys = meta(
    'access.authorized-keys',
    '~/.ssh/authorized_keys',
    'bootstrap',
    hubAccount,
    [account.operation],
    {
      attended: true,
    },
  );
  const sudo = meta('access.sudo', hubAccount, 'bootstrap', 'root', [account.operation], {
    attended: true,
  });
  const login = meta(
    'access.login',
    hubAccount,
    'hub',
    hubAccount,
    [keys.operation, sudo.operation],
    {
      attended: true,
      barrier: true,
    },
  );
  const noSudo = meta(
    'access.no-passwordless-sudo',
    declaration.account,
    'hub',
    'root',
    [login.operation],
    {
      barrier: true,
    },
  );
  const binary = meta('handspike.binary', agentBinaryPath, 'hub', declaration.account, [
    noSudo.operation,
  ]);
  const lingering = meta('agent.lingering', declaration.account, 'hub', 'root', [noSudo.operation]);
  const stopped = meta(
    'agent.stopped',
    declaration.account,
    'hub',
    declaration.system === 'macos' ? 'root' : declaration.account,
    // Only once the Agent's binary is in place, and on Linux once its account lingers, so a run that
    // cannot pair or cannot start the service again never stops a working Agent.
    declaration.system === 'linux' ? [binary.operation, lingering.operation] : [binary.operation],
  );
  const pairing = meta('agent.pairing', declaration.node, 'hub', declaration.account, [
    binary.operation,
    stopped.operation,
  ]);
  const service = meta(
    'agent.service',
    declaration.account,
    'hub',
    declaration.system === 'macos' ? 'root' : declaration.account,
    declaration.system === 'linux' ? [pairing.operation, lingering.operation] : [pairing.operation],
  );

  const steps: HubRunStep[] = [
    {
      executor: async () => logins.executor('bootstrap', 'root'),
      inputs: async () => ({ account: hubAccount, system: declaration.system }),
      meta: account,
    },
    {
      executor: async () => logins.executor('bootstrap', hub),
      inputs: async () => ({ keys: [context.hubKey.publicKey] }),
      meta: keys,
    },
    {
      executor: async () => logins.executor('bootstrap', 'root'),
      inputs: async () => ({ account: hubAccount, system: declaration.system }),
      meta: sudo,
    },
    {
      // The check of ADR-0033: a new login with the Hub's key, while the bootstrap login that made
      // the change stays open. Once it passes, the bootstrap login is closed for good.
      completed: async () => logins.closeBootstrap(),
      executor: async () => logins.executor('hub', 'login'),
      inputs: async () => ({ account: hubAccount }),
      meta: login,
    },
    {
      executor: async () => logins.executor('hub', 'root'),
      inputs: async () => ({ account: declaration.account }),
      meta: noSudo,
    },
    {
      executor: async () => logins.executor('hub', managed),
      inputs: async () => {
        // The Hub's checked copy on the machine is its build for the machine's target, so the
        // Agent's copy is made from it, and checked against the build's hash.
        const opened = await logins.hubConnection();
        const build = await context.builds.file('agent', opened.target);
        if (build === undefined) {
          throw new Error(
            `The Hub has no Agent build for ${opened.target} at ${context.version} in ${context.builds.folder}.`,
          );
        }
        return {
          mode: 0o755,
          path: agentBinaryPath,
          sha256: build.sha256,
          source: opened.installed,
        };
      },
      meta: binary,
    },
  ];
  if (declaration.system === 'linux') {
    steps.push({
      executor: async () => logins.executor('hub', 'root'),
      inputs: async () => ({ account: declaration.account }),
      meta: lingering,
    });
  }
  // What pairing does in this run, decided once, when the first step that needs it starts.
  let planned: Promise<PairingPlan> | undefined;
  const plan = async (): Promise<PairingPlan> => {
    planned ??= (async () => {
      const executor = await logins.executor('hub', managed);
      const made = pairingPlan(
        nodeCredentials(context.database),
        declaration,
        agentOrigin,
        await readAgentStore(executor, agentPaths(executor).state),
      );
      if (made.kind === 'repair') {
        secrets.push(made.set.agentCredential, made.set.cliCredential, made.set.hubCredential);
      }
      return made;
    })();
    return planned;
  };
  steps.push(
    {
      // The Agent's `pair` refuses while the Agent runs, so a run that pairs it again stops it
      // first; `agent.service` then starts it with the new pairing.
      executor: async () =>
        logins.executor('hub', declaration.system === 'macos' ? 'root' : managed),
      inputs: async () => ({
        account: declaration.account,
        stopped: (await plan()).kind === 'repair',
        system: declaration.system,
      }),
      meta: stopped,
    },
    {
      // A new set is recorded only once the Agent holds it, which the formula's verify saw, so a
      // pairing that fails leaves the Hub's credentials as they were.
      completed: async () => {
        const held = await plan();
        if (held.kind === 'repair') {
          nodeCredentials(context.database).record(
            declaration.node,
            held.set,
            context.now(),
            held.planned,
            agentOrigin,
          );
        }
      },
      executor: async () => logins.executor('hub', managed),
      inputs: async (executor) => {
        const held = await plan();
        if (held.kind === 'unknown') {
          // Fails the operation with what the store's reader found when the run planned, so a store
          // that reads differently by the probe never passes on a pairing the plan did not check.
          throw new Error(`agent.pairing does not know this shape: ${held.reason}`);
        }
        const pairingInputs = {
          ...agentPaths(executor),
          agentCredentialSha256: held.hashes.agentCredentialSha256,
          hubCredentialSha256: held.hashes.hubCredentialSha256,
          hubOrigin: declaration.hubOrigin,
          node: declaration.node,
        };
        if (held.kind !== 'repair') {
          return pairingInputs;
        }
        const bundle = writePairingBundle({
          agentCredential: held.set.agentCredential,
          cliCredential: held.set.cliCredential,
          hubCredentialSha256: held.hashes.hubCredentialSha256,
          hubOrigin: declaration.hubOrigin,
          node: declaration.node,
        });
        return { ...pairingInputs, bundle: JSON.stringify(bundle) };
      },
      meta: pairing,
    },
    {
      // The account the Agent runs as, which the reinstall of ADR-0040 step 2 acts as, is recorded
      // only once the service runs the Agent as it, so a failed adoption leaves the earlier one.
      completed: async () =>
        sshRoutes(context.database).recordManagedAccount(declaration.node, declaration.account),
      executor: async () =>
        logins.executor('hub', declaration.system === 'macos' ? 'root' : managed),
      inputs: async () => {
        // The service's paths are under the managed account's home, which only its own executor
        // reports: on macOS this operation acts as root.
        const paths = agentPaths(await logins.executor('hub', managed));
        const { installed } = await logins.hubConnection();
        return {
          account: declaration.account,
          agent: paths.agent,
          ...(declaration.system === 'macos' ? { installer: installed } : {}),
          listen,
          state: paths.state,
          system: declaration.system,
        };
      },
      meta: service,
    },
  );
  return steps;
}

/** The Agent's binary and state folder under the managed account's home, as its executor reports it. */
export function agentPaths(executor: Executor): { agent: string; state: string } {
  return {
    agent: resolvePath(executor, agentBinaryPath),
    state: childPath(executor.home, agentStateUnderHome),
  };
}

/**
 * What pairing does in one run: nothing new when the Agent holds the pairing the Hub holds
 * (`current`), or when its store is a shape handspike cannot read (`unknown`, so `agent.pairing`
 * fails on it and nothing is issued); otherwise pair it again with a new set (`repair`), recorded
 * only while the Hub still holds the pairing it `planned` against. `hashes` are what
 * `agent.pairing` checks the store against.
 */
type PairingPlan =
  | { readonly kind: 'current'; readonly hashes: PairingHashes }
  | { readonly kind: 'unknown'; readonly reason: string }
  | {
      readonly kind: 'repair';
      readonly hashes: PairingHashes;
      readonly set: CredentialSet;
      readonly planned: PlannedPairing;
    };

/** Decides the run's pairing from the Agent's store and what the Hub holds for the Node. */
function pairingPlan(
  credentials: NodeCredentials,
  declaration: Declaration,
  agentOrigin: string,
  store: AgentStore,
): PairingPlan {
  const held = credentials.pairingHashes(declaration.node);
  const paired = credentials.node(declaration.node);
  if (store.kind === 'unknown') {
    return { kind: 'unknown', reason: store.reason };
  }
  if (
    held !== undefined &&
    store.kind === 'paired' &&
    store.node === declaration.node &&
    store.hubOrigin === declaration.hubOrigin &&
    store.agentCredentialSha256 === held.agentCredentialSha256 &&
    store.hubCredentialSha256 === held.hubCredentialSha256 &&
    paired?.agentOrigin === agentOrigin
  ) {
    return { hashes: held, kind: 'current' };
  }
  const set = newCredentialSet();
  return {
    hashes: {
      agentCredentialSha256: credentialHash(set.agentCredential),
      hubCredentialSha256: credentialHash(set.hubCredential),
    },
    kind: 'repair',
    planned: { hashes: held, pairedAt: paired?.pairedAt, revokedAt: paired?.revokedAt },
    set,
  };
}
