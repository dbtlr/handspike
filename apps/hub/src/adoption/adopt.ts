import type { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { newRunIdentity } from '@handspike/api/identity.js';
import type { NodeIdentity, RunIdentity } from '@handspike/api/identity.js';
import { readPairingCode } from '@handspike/api/pairing.js';
import type { Executor } from '@handspike/engine/executor/executor.js';
import { resolvePath } from '@handspike/engine/executor/executor.js';
import { childPath } from '@handspike/engine/executor/path.js';
import type { Formula } from '@handspike/engine/formula/formula.js';
import { askToPair, readAgentStore } from '@handspike/engine/formulas/adoption/pairing.js';
import type { AgentStore, PairingInputs } from '@handspike/engine/formulas/adoption/pairing.js';
import { desktopSession } from '@handspike/engine/formulas/adoption/service.js';
import { mustRun } from '@handspike/engine/formulas/adoption/shared.js';
import { agentStateUnderHome } from '@handspike/service/state-folder.js';
import { EX_DATAERR, FatalError } from '@loomcli/core';

import { nodeCredentials } from '../database/credentials.js';
import type { NodeCredentials, PairingHashes } from '../database/credentials.js';
import { hubRunStore } from '../database/hub-runs.js';
import type { HubLogin, HubOperation, HubRunRecord } from '../database/hub-runs.js';
import { pairingRequests } from '../database/pairing-requests.js';
import { sshRoutes } from '../database/ssh-routes.js';
import { updateStore } from '../database/updates.js';
import type { InspectionResult, SshAccount, SshConnect, SshConnection } from '../ssh/connection.js';
import {
  knownHostsName,
  normalHostKey,
  pinnedKeys,
  readKnownHosts,
  sameKeys,
} from '../ssh/known-hosts.js';
import { canonicalIdentity } from '../ssh/options.js';
import { anchorSha256, storedTrustAnchor } from '../store/trust-anchor.js';
import type { Builds } from '../update/builds.js';
import { carryOutHubRun } from './carry-out.js';
import type { HubRunStep } from './carry-out.js';
import { hubAccount } from './declaration.js';
import type { Declaration } from './declaration.js';
import type { HubKey } from './hub-key.js';

// Adoption (ADR-0033's changelog of 2026-12-02): the run that makes a machine a Node, which the Hub
// carries out itself over SSH (ADR-0044's section on such runs). By default the Hub logs in as the
// one account the declaration names, authorizes its key there through the bootstrap login, checks
// it with a new login by that key, and places and pairs the Agent through that login, with no root
// and no other account (ADR-0047). Under the server pattern it sets up its own account and sudo
// rule first, and root does the root work. Each operation is a formula through the executor of the
// account it names; the run is recorded before any connection opens. The Agent pairs through the
// exchange of ADR-0053 and no other: over the pinned SSH connection the Hub runs its `pair`, reads
// the pairing code, and approves that pairing request itself.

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
  inspection: () => InspectionResult;
  executor: (login: HubLogin, as: SshAccount) => Promise<Executor>;
  /** The connection the Hub's key logs in by, opened when first needed. */
  hubConnection: () => Promise<SshConnection>;
  closeBootstrap: () => Promise<void>;
  closeAll: () => Promise<void>;
};

/**
 * Carries out the adoption run for the declared machine and resolves with its record. Refuses,
 * with `AdoptionRefusedError` and before anything is recorded, a Hub that has never served and so
 * holds no trust anchor, a Node the Hub reaches by another SSH route or logs in to as another
 * account, and a machine whose route is another Node's. The caller holds the Node's and the
 * machine's locks and has ended any stopped run of the Node.
 */
export async function adopt(
  context: AdoptionContext,
  declaration: Declaration,
  run: RunIdentity = newRunIdentity(),
): Promise<AdoptionRecord> {
  if (storedTrustAnchor(context.database) === undefined) {
    // An Agent pairs only with a Hub that serves TLS under its anchor (ADR-0053).
    throw new AdoptionRefusedError(
      `The Hub has never served, so it holds no trust anchor and no Agent can pair with it. Start handspike-hub serve so that it serves at ${declaration.hubOrigin}, then adopt again.`,
    );
  }
  const address = machineAddress(declaration);
  const routes = sshRoutes(context.database);
  const route = { account: hubLoginAccount(declaration), address, port: declaration.port };
  const held = routes.get(declaration.node);
  if (held !== undefined && (held.address !== route.address || held.port !== route.port)) {
    throw new AdoptionRefusedError(
      `The Hub reaches ${declaration.node} at ${held.address}:${String(held.port)}, not ${route.address}:${String(route.port)}. Changing a Node's SSH route is an action of its own, which is not built yet.`,
    );
  }
  if (held !== undefined && held.account !== route.account) {
    throw new AdoptionRefusedError(
      `The Hub logs in to ${declaration.node} as ${held.account}, not ${route.account}, so it cannot adopt it ${declaration.serverPattern ? 'under the server pattern' : 'as one account'}. Changing a Node's SSH route is an action of its own, which is not built yet.`,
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
  const activation = { startsAtNextLogin: false };
  const steps = adoptionSteps(context, declaration, address, logins, activation);
  try {
    const record = await carryOutHubRun(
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
    return {
      ...record,
      inspection: logins.inspection(),
      startsAtNextLogin: activation.startsAtNextLogin,
    };
  } finally {
    await logins.closeAll();
  }
}

/**
 * The account the Hub logs in to the machine as with its key: its own under the server pattern,
 * else the one account the Node is (ADR-0047).
 */
export const hubLoginAccount = (declaration: Pick<Declaration, 'account' | 'serverPattern'>) =>
  declaration.serverPattern ? hubAccount : declaration.account;

/**
 * What an adoption ends with: the run as the Hub recorded it, and whether the Agent, paired and in
 * place, starts only at its account's next desktop login, so it cannot report before then.
 */
export type AdoptionRecord = HubRunRecord & {
  readonly inspection: InspectionResult;
  readonly startsAtNextLogin: boolean;
};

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
  let inspection: InspectionResult = {
    error: 'The bootstrap connection could not run inspection.',
  };
  const inspect = {
    needsFacts: declaration.needsFacts ?? [],
    report: (result: InspectionResult) => {
      inspection = result;
    },
  };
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
          : { account: hubLoginAccount(declaration), keyFile: context.hubKey.keyFile },
        {
          build: (buildTarget) => context.builds.present('agent', buildTarget),
          // A Node that is one account runs that account's own copy of the executor, as that
          // account only; the server pattern runs root's (ADR-0045).
          copy: declaration.serverPattern ? 'root' : 'login',
          folder,
          knownHostsFile: context.knownHostsFile,
          ...(login === 'bootstrap' ? { inspection: inspect } : {}),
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
    inspection: () => inspection,
  };
}

// The adoption's operations, in order: the access steps of the declared arrangement, then the
// steps that place and pair the Agent, which every arrangement shares. Each requires the one before
// it that it depends on, and the access operations are attended (ADR-0010), so a failure among
// them stops the run.
function adoptionSteps(
  context: AdoptionContext,
  declaration: Declaration,
  address: string,
  logins: Logins,
  activation: { startsAtNextLogin: boolean },
): HubRunStep[] {
  const managed = { account: declaration.account };
  const server = declaration.serverPattern;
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

  const access = server
    ? serverAccess(context, declaration, logins, meta)
    : accountAccess(context, declaration, logins, meta);
  const ready = access.at(-1)?.meta.operation ?? '';
  // Root installs the LaunchDaemon and turns on lingering only under the server pattern; a Node that
  // is one account installs its own service, in its login session on macOS.
  const serviceAs = server && declaration.system === 'macos' ? 'root' : declaration.account;
  const serviceExecutor = async () =>
    logins.executor('hub', server && declaration.system === 'macos' ? 'root' : managed);
  const unit = server ? ('daemon' as const) : ('login-session' as const);

  const binary = meta('handspike.binary', agentBinaryPath, 'hub', declaration.account, [ready]);
  const lingering = meta('agent.lingering', declaration.account, 'hub', 'root', [ready]);
  const lingers = server && declaration.system === 'linux';
  const stopped = meta(
    'agent.stopped',
    declaration.account,
    'hub',
    serviceAs,
    // Only once the Agent's binary is in place, and under the server pattern on Linux once its
    // account lingers, so a run that cannot pair or cannot start the service again never stops a
    // working Agent.
    lingers ? [binary.operation, lingering.operation] : [binary.operation],
  );
  const pairing = meta('agent.pairing', declaration.node, 'hub', declaration.account, [
    binary.operation,
    stopped.operation,
  ]);
  const service = meta(
    'agent.service',
    declaration.account,
    'hub',
    serviceAs,
    lingers ? [pairing.operation, lingering.operation] : [pairing.operation],
  );

  const steps: HubRunStep[] = [
    ...access,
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
  if (lingers) {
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
      return pairingPlan(
        nodeCredentials(context.database),
        declaration,
        agentOrigin,
        await readAgentStore(executor, agentPaths(executor).state),
      );
    })();
    return planned;
  };
  steps.push(
    {
      // The Agent's `pair` refuses while the Agent runs, so a run that pairs it again stops it
      // first; `agent.service` then starts it with the new pairing.
      executor: serviceExecutor,
      inputs: async () => ({
        account: declaration.account,
        stopped: (await plan()).kind === 'pair',
        system: declaration.system,
        ...(declaration.system === 'macos' ? { unit } : {}),
      }),
      meta: stopped,
    },
    {
      // Pairing again sends the Agent's pairing request and approves it before the formula runs,
      // which then finishes it on the machine, so its inputs are the hashes the approval recorded.
      executor: async () => logins.executor('hub', managed),
      inputs: async (executor) => {
        const held = await plan();
        if (held.kind === 'unknown') {
          // Fails the operation with what the store's reader found when the run planned, so a store
          // that reads differently by the probe never passes on a pairing the plan did not check.
          throw new Error(`agent.pairing does not know this shape: ${held.reason}`);
        }
        const asked = {
          ...agentPaths(executor),
          hubOrigin: declaration.hubOrigin,
          node: declaration.node,
        };
        const hashes =
          held.kind === 'current'
            ? held.hashes
            : await pairThroughExchange(context, executor, asked, agentOrigin);
        return {
          ...asked,
          agentCredentialSha256: hashes.agentCredentialSha256,
          hubCredentialSha256: hashes.hubCredentialSha256,
        } satisfies PairingInputs;
      },
      meta: pairing,
    },
    {
      // The account the Agent runs as, which the reinstall of ADR-0040 step 2 acts as, is recorded
      // only once the service runs the Agent as it, so a failed adoption leaves the earlier one. A
      // login-session agent on macOS whose account has no desktop session is installed to start at
      // the account's next login (Q2 of HSPK-94): the run then completes with the Agent paired but
      // not yet reporting.
      completed: async () => {
        sshRoutes(context.database).recordManagedAccount(declaration.node, declaration.account);
        if (declaration.system === 'macos' && unit === 'login-session') {
          const on = await logins.executor('hub', managed);
          const uid = (await mustRun(on, 'id', ['-u'])).stdout.trim();
          activation.startsAtNextLogin = !(await desktopSession(on, uid));
        }
      },
      executor: serviceExecutor,
      inputs: async () => {
        // The service's paths are under the managed account's home, which only its own executor
        // reports: for the LaunchDaemon this operation acts as root.
        const paths = agentPaths(await logins.executor('hub', managed));
        const { installed } = await logins.hubConnection();
        return {
          account: declaration.account,
          agent: paths.agent,
          ...macosUnit(declaration.system, unit, installed),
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

/**
 * What `agent.service` takes on macOS beside the shared inputs: which service, and for the
 * LaunchDaemon root's checked installer. Nothing on Linux.
 */
export function macosUnit(
  system: Declaration['system'],
  unit: 'daemon' | 'login-session',
  installer: string,
): { unit?: 'daemon' | 'login-session'; installer?: string } {
  if (system !== 'macos') {
    return {};
  }
  return unit === 'daemon' ? { installer, unit } : { unit };
}

type Meta = (
  formula: string,
  subject: string,
  login: HubLogin,
  account: string,
  requires: readonly string[],
  marks?: { attended?: boolean; barrier?: boolean },
) => HubOperation;

// The access steps of the server pattern (ADR-0033): the Hub's own account, its keys, and its sudo
// rule through the bootstrap login; a new login with the Hub's key that checks them; and a check
// that the managed account has no sudo rule without a password.
function serverAccess(
  context: AdoptionContext,
  declaration: Declaration,
  logins: Logins,
  meta: Meta,
): HubRunStep[] {
  const hub = { account: hubAccount };
  const account = meta('access.account', hubAccount, 'bootstrap', 'root', [], { attended: true });
  const keys = meta(
    'access.authorized-keys',
    '~/.ssh/authorized_keys',
    'bootstrap',
    hubAccount,
    [account.operation],
    { attended: true },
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
    { attended: true, barrier: true },
  );
  const noSudo = meta(
    'access.no-passwordless-sudo',
    declaration.account,
    'hub',
    'root',
    [login.operation],
    { barrier: true },
  );
  return [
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
      inputs: async () => ({ account: hubAccount, sudo: true }),
      meta: login,
    },
    {
      executor: async () => logins.executor('hub', 'root'),
      inputs: async () => ({ account: declaration.account }),
      meta: noSudo,
    },
  ];
}

// The access steps of a Node that is one account (ADR-0047): the Hub's key among the account's
// own authorized keys, through the bootstrap login as the account, then a new login with the
// Hub's key that checks it. No other account, no sudo, and no root.
function accountAccess(
  context: AdoptionContext,
  declaration: Declaration,
  logins: Logins,
  meta: Meta,
): HubRunStep[] {
  const key = meta(
    'access.authorized-key',
    '~/.ssh/authorized_keys',
    'bootstrap',
    declaration.account,
    [],
    { attended: true },
  );
  const login = meta(
    'access.login',
    declaration.account,
    'hub',
    declaration.account,
    [key.operation],
    {
      attended: true,
      barrier: true,
    },
  );
  return [
    {
      executor: async () => logins.executor('bootstrap', 'login'),
      inputs: async () => ({ key: context.hubKey.publicKey }),
      meta: key,
    },
    {
      completed: async () => logins.closeBootstrap(),
      executor: async () => logins.executor('hub', 'login'),
      inputs: async () => ({ account: declaration.account, sudo: false }),
      meta: login,
    },
  ];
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
 * fails on it and no pairing request is made); otherwise pair it through the exchange (`pair`).
 * `hashes` are what `agent.pairing` checks the store against.
 */
type PairingPlan =
  | { readonly kind: 'current'; readonly hashes: PairingHashes }
  | { readonly kind: 'unknown'; readonly reason: string }
  | { readonly kind: 'pair' };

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
  return { kind: 'pair' };
}

/**
 * Pairs the Agent through ADR-0053's exchange over the pinned SSH connection, and resolves with
 * the hashes the Hub then holds for the Node. It runs the Agent's `pair --no-wait` as the managed
 * account. A pending pairing request is approved here, with replacement, the Agent's listener as its
 * address, and the Hub's own anchor; its pairing code is held only in this call, until the
 * approval, and no message names it. An Agent that answers paired finished a pairing request the Hub
 * approved before, in an adoption that stopped part way, so nothing is approved; when that approval
 * recorded another Agent origin than `agentOrigin`, the Agent is asked once more, which makes a new
 * pairing request that is approved with `agentOrigin`. Throws naming why when `pair` fails, the
 * approval ends as anything but approved, or the Hub still holds another Agent origin.
 */
async function pairThroughExchange(
  context: AdoptionContext,
  executor: Executor,
  asked: Pick<PairingInputs, 'agent' | 'state' | 'hubOrigin'> & { readonly node: NodeIdentity },
  agentOrigin: string,
): Promise<PairingHashes> {
  const held = () => nodeCredentials(context.database).node(asked.node)?.agentOrigin;
  let hashes = await askAndApprove(context, executor, asked, agentOrigin);
  if (held() !== agentOrigin) {
    hashes = await askAndApprove(context, executor, asked, agentOrigin);
  }
  const recorded = held();
  if (recorded !== agentOrigin) {
    throw new Error(
      `The Hub holds ${recorded ?? 'no Agent origin'} for the Agent of ${asked.node}, not ${agentOrigin}, after pairing it twice.`,
    );
  }
  return hashes;
}

/** One ask of the Agent's `pair --no-wait`, with the approval of a pending pairing request. */
async function askAndApprove(
  context: AdoptionContext,
  executor: Executor,
  asked: Pick<PairingInputs, 'agent' | 'state' | 'hubOrigin'> & { readonly node: NodeIdentity },
  agentOrigin: string,
): Promise<PairingHashes> {
  const answer = await askToPair(executor, asked);
  if (answer.kind === 'failed') {
    throw new Error(answer.detail);
  }
  if (answer.kind === 'pending') {
    const code = readPairingCode(answer.code);
    const anchor = storedTrustAnchor(context.database);
    if (code === undefined || anchor === undefined) {
      throw new Error(
        code === undefined
          ? `The Agent's pair answered with a pairing code that is not one, so the Hub approved nothing.`
          : 'The Hub holds no trust anchor, so it approved nothing.',
      );
    }
    const approved = pairingRequests(context.database).approve({
      agentOrigin,
      anchorSha256: anchorSha256(anchor.certificate),
      code,
      node: asked.node,
      now: context.now(),
      replace: true,
    });
    if (approved.outcome !== 'approved') {
      throw new Error(
        `The Hub did not approve the pairing request of ${asked.node}: the approval ended as ${approved.outcome}.`,
      );
    }
  }
  const hashes = nodeCredentials(context.database).pairingHashes(asked.node);
  if (hashes === undefined) {
    throw new Error(
      `The Agent's pair answered ${answer.kind}, but the Hub holds no pairing for ${asked.node}: it was revoked or never approved. Adopt the machine again.`,
    );
  }
  return hashes;
}
