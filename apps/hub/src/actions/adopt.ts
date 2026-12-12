import { chmod, mkdir, readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

import type { NodeIdentity } from '@handspike/api/identity.js';
import { takeExclusiveLock } from '@handspike/service/exclusive-lock.js';
import { EX_DATAERR, EX_TEMPFAIL, EX_UNAVAILABLE, FatalError } from '@loomcli/core';
import type { ActionHandler } from '@loomcli/core';

import Package from '../../package.json' with { type: 'json' };
import { adopt, adoptionLockFolder, machineAddress, machineLockName } from '../adoption/adopt.js';
import type { AdoptionRecord } from '../adoption/adopt.js';
import { readDeclaration } from '../adoption/declaration.js';
import type { Declaration } from '../adoption/declaration.js';
import { adoptionFormulas } from '../adoption/formulas.js';
import { hubKey } from '../adoption/hub-key.js';
import type { nodeAdoptCommand } from '../commands/node-adopt.js';
import { nodeCredentials } from '../database/credentials.js';
import { hubRunStore } from '../database/hub-runs.js';
import type { HubRunRecord } from '../database/hub-runs.js';
import { openExistingDatabase } from '../database/open.js';
import { lastReports } from '../database/stores.js';
import { sshConnect } from '../ssh/connect.js';
import { buildsFolderFrom, hubBuilds } from '../update/builds.js';
import { databasePathFrom } from './serve.js';

// `handspike-hub node adopt` (ADR-0033's changelog of 2026-12-02): reads the declaration, holds the
// Node's and the machine's locks, ends a run of the Node's that a stopped adoption left, carries out
// the adoption run, and waits until the Agent has reported under the pairing the Hub holds, or,
// when the Agent starts only at its account's next desktop login, says it is paired and awaiting
// its first report. The Hub's SSH material lives in the folder beside its database: its key pair,
// its known-hosts file, and a folder for each open connection.

/**
 * What `node adopt` writes to stdout: the run as the Hub recorded it, where the Agent stands, and
 * when it reported under the pairing the Hub holds.
 */
export type AdoptionResult = {
  readonly node: NodeIdentity;
  readonly run: string;
  /**
   * `reported` once the Agent reported under the pairing the Hub holds, which makes the machine a
   * Node; `awaiting-first-report` when the run completed with the Agent paired and in place, but
   * its account has no desktop session for it to start in, so it reports at the next login;
   * `failed` otherwise.
   */
  readonly state: 'reported' | 'awaiting-first-report' | 'failed';
  readonly operations: readonly {
    readonly operation: string;
    readonly status: string;
    readonly login: string;
    readonly account: string;
    readonly detail: string | null;
  }[];
  /**
   * When the Hub heard the Agent report under the pairing it holds, or null when it did not within
   * the wait.
   */
  readonly reportedAt: string | null;
};

/** The declaration file could not be read, or does not declare a machine. */
export class DeclarationError extends FatalError {
  static override readonly code = 'bad-declaration';
  static override readonly exitCode = EX_DATAERR;

  constructor(file: string, issues: readonly string[]) {
    super(`The declaration ${file} does not declare a machine:\n- ${issues.join('\n- ')}`);
    this.name = 'DeclarationError';
  }
}

/** Another adoption, or a reinstall, of the same Node or the same machine holds its lock. */
export class AdoptionUnderWayError extends FatalError {
  static override readonly code = 'adoption-under-way';
  static override readonly exitCode = EX_TEMPFAIL;

  /** `what` names the Node, or the machine as `the machine at <address>:<port>`. */
  constructor(what: string) {
    super(
      `Another adoption or reinstall of ${what} is running. Wait for it to end, then try again.`,
    );
    this.name = 'AdoptionUnderWayError';
  }
}

/** The run did not complete, or the Agent did not report in time. */
export class AdoptionFailedError extends FatalError {
  static override readonly code = 'adoption-failed';
  static override readonly exitCode = EX_UNAVAILABLE;

  constructor(message: string) {
    super(message);
    this.name = 'AdoptionFailedError';
  }
}

export const adoptNode: ActionHandler<typeof nodeAdoptCommand> = async ({ host, options, out }) => {
  const file = resolve(host.cwd, options.declaration);
  const declaration = await readDeclarationFile(file);
  const databasePath = databasePathFrom(host, options.database);
  const sshFolder = join(dirname(databasePath), 'ssh');
  const database = openExistingDatabase(databasePath);
  try {
    const lockFolder = adoptionLockFolder(databasePath);
    await mkdirOwned(lockFolder);
    const address = machineAddress(declaration);
    const lock = takeExclusiveLock(join(lockFolder, `${declaration.node}.lock`));
    if (lock === undefined) {
      throw new AdoptionUnderWayError(declaration.node);
    }
    let machineLock: ReturnType<typeof takeExclusiveLock>;
    try {
      machineLock = takeExclusiveLock(join(lockFolder, machineLockName(address, declaration.port)));
    } catch (error) {
      lock.release();
      throw error;
    }
    if (machineLock === undefined) {
      lock.release();
      throw new AdoptionUnderWayError(`the machine at ${address}:${String(declaration.port)}`);
    }
    try {
      const ended = hubRunStore(database).endStopped(declaration.node, now());
      if (ended.length > 0) {
        await out.info(
          `Ended ${String(ended.length)} adoption run(s) of ${declaration.node} that the Hub stopped without ending.`,
        );
      }
      const record = await adopt(
        {
          builds: hubBuilds(buildsFolderFrom(host, options.builds, databasePath), Package.version),
          connect: sshConnect(host),
          connectionsFolder: join(sshFolder, 'c'),
          database,
          formulas: adoptionFormulas,
          hubKey: await hubKey(host, sshFolder),
          knownHostsFile: join(sshFolder, 'known_hosts'),
          now,
          version: Package.version,
        },
        declaration,
      );
      const state = await adoptionState(database, record, options.wait * 1000);
      await out.results(resultOf(record, state));
      switch (state.kind) {
        case 'failed': {
          throw new AdoptionFailedError(
            `Adopting ${declaration.node} stopped at ${state.operation}: ${state.detail}`,
          );
        }
        case 'no-report': {
          throw new AdoptionFailedError(
            `The Agent on ${declaration.node} did not report within ${String(options.wait)} seconds. Check that the Hub serves at ${declaration.hubOrigin} and that the machine can reach it.`,
          );
        }
        case 'awaiting-first-report': {
          await out.info(
            `${declaration.node} is paired, awaiting its first report: ${declaration.account} has no desktop session, so its Agent starts at their next login and reports then. It is not a Node until it reports; nothing needs adopting again.`,
          );
          break;
        }
        case 'reported': {
          await out.info(`${declaration.node} is a Node: its Agent reported at ${state.at}.`);
          break;
        }
        default: {
          const exhaustive: never = state;
          throw new Error(`Unknown adoption state ${String(exhaustive)}.`);
        }
      }
    } finally {
      machineLock.release();
      lock.release();
    }
  } finally {
    database.close();
  }
};

// The Hub's time, in `toISOString` form.
function now(): string {
  return new Date().toISOString();
}

/**
 * Reads the declaration file. A file that is not valid JSON is refused saying only that, since
 * the parser's message quotes the text, which holds the bootstrap password.
 */
export async function readDeclarationFile(file: string): Promise<Declaration> {
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    throw new DeclarationError(file, [error instanceof Error ? error.message : String(error)]);
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new DeclarationError(file, ['the file is not valid JSON']);
  }
  const read = readDeclaration(value);
  if (!read.ok) {
    throw new DeclarationError(file, read.issues);
  }
  return read.declaration;
}

async function mkdirOwned(folder: string): Promise<void> {
  await mkdir(folder, { mode: 0o700, recursive: true });
  await chmod(folder, 0o700);
}

/**
 * Where an adoption run leaves the Agent: `failed` at the first operation that did not complete;
 * `reported` once it reported under the pairing the Hub holds; `awaiting-first-report` when the
 * run installed it to start at its account's next desktop login and it has not reported, which the
 * Hub does not wait for, since no report can come before that login; otherwise, waiting up to
 * `waitMs` for the report, `no-report` when none came.
 */
export async function adoptionState(
  database: Parameters<typeof lastReports>[0],
  record: AdoptionRecord,
  waitMs: number,
): Promise<
  | { readonly kind: 'failed'; readonly operation: string; readonly detail: string }
  | { readonly kind: 'reported'; readonly at: string }
  | { readonly kind: 'awaiting-first-report' }
  | { readonly kind: 'no-report' }
> {
  const unfinished = record.operations.find((each) => each.status !== 'completed');
  if (unfinished !== undefined) {
    const failed = record.operations.find((each) => each.status === 'failed') ?? unfinished;
    return { detail: failed.detail ?? 'see the run', kind: 'failed', operation: failed.operation };
  }
  const at = await reportUnderPairing(database, record.node, record.startsAtNextLogin ? 0 : waitMs);
  if (at !== undefined) {
    return { at, kind: 'reported' };
  }
  return { kind: record.startsAtNextLogin ? 'awaiting-first-report' : 'no-report' };
}

/**
 * When the Hub heard `node`'s Agent report under the pairing the Hub holds now, waiting up to
 * `timeoutMs`; or undefined when it did not. An Agent the run paired reports at its start
 * (ADR-0043), so this waits for that first report; an Agent a converged run left running has
 * already reported under its pairing, and reports again only on its schedule.
 */
export async function reportUnderPairing(
  database: Parameters<typeof lastReports>[0],
  node: NodeIdentity,
  timeoutMs: number,
): Promise<string | undefined> {
  const credentials = nodeCredentials(database);
  const paired = credentials.node(node);
  const hashes = credentials.pairingHashes(node);
  if (paired === undefined || hashes === undefined) {
    return undefined;
  }
  const heard = await firstReportSince(database, node, paired.pairedAt, timeoutMs);
  // A `node revoke` or `node pair` while it waited ends the pairing it waited under, even one at
  // the same instant: the pairing is told by its credentials, not by when it was made.
  const after = credentials.pairingHashes(node);
  return after?.agentCredentialSha256 === hashes.agentCredentialSha256 &&
    after.hubCredentialSha256 === hashes.hubCredentialSha256
    ? heard
    : undefined;
}

/**
 * When the Hub heard `node`'s Agent report at or after `since`, waiting up to `timeoutMs`; or
 * undefined when it did not.
 */
export async function firstReportSince(
  database: Parameters<typeof lastReports>[0],
  node: NodeIdentity,
  since: string,
  timeoutMs: number,
  pollMs = 500,
): Promise<string | undefined> {
  const reports = lastReports(database);
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const heard = reports.get(node)?.heardAt;
    if (heard !== undefined && heard >= since) {
      return heard;
    }
    if (Date.now() >= deadline) {
      return undefined;
    }
    // oxlint-disable-next-line eslint/no-await-in-loop -- polling the database until the deadline.
    await Bun.sleep(pollMs);
  }
}

function resultOf(
  record: HubRunRecord,
  state: Awaited<ReturnType<typeof adoptionState>>,
): AdoptionResult {
  return {
    node: record.node,
    operations: record.operations.map((each) => ({
      account: each.account,
      detail: each.detail ?? null,
      login: each.login,
      operation: each.operation,
      status: each.status,
    })),
    reportedAt: state.kind === 'reported' ? state.at : null,
    run: record.run,
    state:
      state.kind === 'reported' || state.kind === 'awaiting-first-report' ? state.kind : 'failed',
  };
}
