import type { Database } from 'bun:sqlite';
import { once } from 'node:events';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

import { newAttemptIdentity } from '@handspike/api/identity.js';
import type { AttemptIdentity, InstanceIdentity, NodeIdentity } from '@handspike/api/identity.js';
import type { UpdateManifest } from '@handspike/api/update.js';
import { takeExclusiveLock } from '@handspike/service/exclusive-lock.js';
import type { AgentCalls } from '@handspike/service/hub-connections.js';

import { takePushLock } from '../apply/push-lock.js';
import { behindStore } from '../database/behind.js';
import { nodeCredentials } from '../database/credentials.js';
import { hubCredentials } from '../database/hub-credentials.js';
import { advanceBarrier, networkBlock, networkHold } from '../database/network-hold.js';
import { sshRoutes } from '../database/ssh-routes.js';
import { lastReports } from '../database/stores.js';
import { updateStore } from '../database/updates.js';
import type { AttemptOutcome, UpdateCause, UpdateStep } from '../database/updates.js';
import { agentCallTimeoutMs, statusOfAgent } from '../runs/agent-client.js';
import type { Builds } from './builds.js';
import { callUpdate } from './client.js';
import { describeUpdate, notAtVersionDetail } from './describe.js';

// The Hub brings a Node's Agent and CLI to its own version (ADR-0040, ADR-0041, ADR-0054): step 1,
// the update call over the Node's Agent connection, then step 2, the reinstall over SSH for a Node
// the Hub holds an SSH route to, each inside its bound, then step 3, the operator. One runner works
// one Node at a time, under the Node's update lock. A step succeeds only when, inside its bound,
// the Node's last report names the step's attempt and both programs at the Hub's version, and then
// the Agent's status call over the connection answers 200 naming the Node and the Hub's version,
// which confirms the Agent accepts the Hub's credential (ADR-0053). The Hub learns of reports
// through its database, so the runner reads the database until the bound passes.
//
// A Node is not at the Hub's version when its last report does not name that version for both
// programs, or when its Agent connection names another version, whatever its last report named.
// A revoked Node, and a Node to pair again, the Hub holding no Hub credential for it, get no step.

/** Step 1's bound when `--update-call-bound` names none: 15 minutes. */
export const defaultUpdateCallBoundMs = 15 * 60 * 1000;

/** Step 2's bound when `--reinstall-bound` names none: 10 minutes. */
export const defaultReinstallBoundMs = 10 * 60 * 1000;

/** How long step 1 waits from its start for the Node's connection to be open for calls. */
export const connectionWaitMs = 60 * 1000;

/** How a step's work over SSH ended, before the Hub waits for the report it brings. */
export type ReinstallResult =
  | { readonly kind: 'placed' }
  | { readonly kind: 'failed'; readonly detail: string }
  /** The machine was unreachable or the Agent cannot start until the next desktop login. */
  | { readonly kind: 'unreached'; readonly detail: string };

/**
 * Step 2's work (ADR-0040): stops the Agent's service, puts both binaries at the Hub's version in
 * place, records `attempt` as the one the next start is to complete, and starts the service, over
 * the Hub's own SSH key. `signal` aborts when the step's bound passes.
 */
export type Reinstall = (
  node: NodeIdentity,
  attempt: AttemptIdentity,
  signal: AbortSignal,
) => Promise<ReinstallResult>;

export type UpdateRunnerSettings = {
  readonly database: Database;
  /** The Hub's own version, which it brings every Node to. */
  readonly version: string;
  readonly builds: Builds;
  /** The folder of the Nodes' update locks. */
  readonly updateLocks: string;
  /** The folder of the Nodes' push locks: a step starts only while no push is under way. */
  readonly pushLocks: string;
  /** The Hub's time, an instant in `toISOString` form. */
  readonly now: () => string;
  readonly updateCallBoundMs?: number;
  readonly reinstallBoundMs?: number;
  /**
   * Step 2's work, for a Node the Hub holds an SSH route to; without it, as without a route, step 2
   * does not reach the Node.
   */
  readonly reinstall?: Reinstall;
  /** The Hub's Agent connections, which the update call and the status call travel over. */
  readonly calls: AgentCalls;
  /** How long step 1 waits from its start for a connection open for calls: `connectionWaitMs`. */
  readonly connectionWaitMs?: number;
  /** How often the runner reads the database for the report a step waits for. */
  readonly pollMs?: number;
  /**
   * The wait before an update call is made again after no answer, `update_under_way` or
   * `download_failed`.
   */
  readonly retryMs?: number;
  /** How long a step waits for a push under way to end before it gives up starting. */
  readonly pushWaitMs?: number;
  /** A monotonic clock in milliseconds, which the bounds are measured on. */
  readonly clock?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
};

/** Why the runner started no step. */
export type SkipReason =
  /** The Node is not paired, or was revoked: no step starts until it is paired (ADR-0053). */
  | 'not-paired'
  /** The Hub holds no Hub credential for the Node: no step starts until it is paired again. */
  | 'to-pair-again'
  /** The last report names both programs at the Hub's version, and the connection no other. */
  | 'at-version'
  /** Network recovery permits only an explicit forward repair. */
  | 'network-held'
  | 'network-downgrade'
  /** Both steps failed at this version: step 3 waits for the operator. */
  | 'held'
  /** Another runner holds the Node's update lock. */
  | 'under-way'
  /** A push held the Node's push lock for as long as the runner waited. */
  | 'push-under-way'
  /** The runner was stopped. */
  | 'stopped';

/** What bringing a Node to the version came to. */
export type BringOutcome =
  | { readonly kind: 'skipped'; readonly reason: SkipReason }
  | { readonly kind: 'current'; readonly step: UpdateStep }
  | { readonly kind: 'operator' | 'offline'; readonly failures: readonly string[] }
  | { readonly kind: 'stopped' };

export type UpdateRunner = {
  /**
   * Brings `node` to the Hub's version through its steps, unless a reason in `SkipReason` holds. An
   * operator's ask (`cause` `operator`) runs step 1 even for a Node held at step 3 or at the
   * version (ADR-0041). Never rejects for what a step met: the record says it.
   */
  bring: (node: NodeIdentity, cause: UpdateCause) => Promise<BringOutcome>;
  /** Stops every step in flight at its next wait; each is recorded as stopped. */
  stop: () => void;
};

// How one step ended.
type StepResult = { readonly outcome: Exclude<AttemptOutcome, 'stopped'>; readonly detail: string };

/** The runner stopped while a step waited. */
class StoppedError extends Error {
  constructor() {
    super('The update runner stopped.');
    this.name = 'StoppedError';
  }
}

/** Whether a report's versions put both programs at `version`. */
export const bothAt = (
  versions: { readonly agent: string; readonly cli?: string | undefined } | undefined,
  version: string,
): boolean => versions?.agent === version && versions.cli === version;

/**
 * Whether a Node is known to be at `version`: its last report names it for both programs, and its
 * Agent connection, when it has one, names no other (ADR-0054).
 */
export const knownAtVersion = (
  versions: { readonly agent: string; readonly cli?: string | undefined } | undefined,
  connected: string | undefined,
  version: string,
): boolean => bothAt(versions, version) && (connected === undefined || connected === version);

export function updateRunner(settings: UpdateRunnerSettings): UpdateRunner {
  const {
    builds,
    calls,
    clock = () => performance.now(),
    database,
    now,
    pollMs = 1000,
    pushWaitMs = 30_000,
    reinstall,
    reinstallBoundMs = defaultReinstallBoundMs,
    retryMs = 10_000,
    sleep = Bun.sleep,
    updateCallBoundMs = defaultUpdateCallBoundMs,
    version,
  } = settings;
  const waitForConnectionMs = settings.connectionWaitMs ?? connectionWaitMs;
  const credentials = nodeCredentials(database);
  const routes = sshRoutes(database);
  const hubCredential = hubCredentials(database);
  const reports = lastReports(database);
  const updates = updateStore(database);
  const behind = behindStore(database);
  const stopping = new AbortController();

  const checkStopped = (): void => {
    if (stopping.signal.aborted) {
      throw new StoppedError();
    }
  };

  // Resolves when the runner stops.
  const stopped = once(stopping.signal, 'abort');

  // Waits `ms`, at most `remaining` and never below 0, or less when the runner stops.
  const pause = async (ms: number, remaining = ms): Promise<void> => {
    checkStopped();
    const wait = Math.max(0, Math.min(ms, remaining));
    await Promise.race([sleep(wait), stopped]);
    checkStopped();
  };

  // Why the Hub's work leaves the Node out, read afresh each time: not paired, revoked, or to pair
  // again (ADR-0053, ADR-0054). `undefined` when it gets the steps.
  const leftOut = (node: NodeIdentity): 'not-paired' | 'to-pair-again' | undefined => {
    const paired = credentials.node(node);
    if (paired === undefined || paired.revokedAt !== undefined) {
      return 'not-paired';
    }
    let credential: string | undefined;
    try {
      credential = hubCredential.get(node);
    } catch {
      credential = undefined;
    }
    return credential === undefined ? 'to-pair-again' : undefined;
  };

  // Waits at most `ms` for the Node's connection to be open for calls, or less when the runner
  // stops.
  const waitForConnection = async (node: NodeIdentity, ms: number): Promise<void> => {
    checkStopped();
    await Promise.race([calls.whenOpenForCalls(node, Math.max(0, ms), stopping.signal), stopped]);
    checkStopped();
  };

  // Refreshes the detail of a Node behind for its version, so it names where the steps stand. Under
  // the push lock, as every write to the behind record is, and skipped when a push holds it.
  const refreshBehind = (node: NodeIdentity): void => {
    const lock = takePushLock(settings.pushLocks, node);
    if (lock === undefined) {
      return;
    }
    try {
      const held = behind.get(node);
      if (held?.reason !== 'not-at-hub-version') {
        return;
      }
      const versions = reports.get(node)?.versions;
      const update = describeUpdate(updates.get(node), version);
      behind.mark(
        node,
        'not-at-hub-version',
        update === undefined && bothAt(versions, version)
          ? `The Agent and the CLI report the Hub's version, ${version}.`
          : notAtVersionDetail(versions?.agent, update),
        undefined,
        now(),
      );
    } finally {
      lock.release();
    }
  };

  function networkRestriction(node: NodeIdentity, cause: UpdateCause): SkipReason | undefined {
    if (!networkBlock(database, node)) {
      return undefined;
    }
    const connected = calls.agentVersion(node);
    if (cause !== 'operator' || !connected || !calls.openForCalls(node)) {
      return 'network-held';
    }
    const cli = reports.get(node)?.versions.cli;
    const order = Bun.semver.order(connected, version);
    if (order > 0 || (cli && Bun.semver.order(cli, version) > 0)) {
      return 'network-downgrade';
    }
    if (order === 0 && (!cli || cli === version)) {
      return 'network-held';
    }
    return undefined;
  }

  // Records step 1 as under way under the Node's push lock, so no push is under way as it starts
  // and none starts after it: a push checks the record under the same lock.
  const startFirstStep = async (
    node: NodeIdentity,
    attempt: AttemptIdentity,
    cause: UpdateCause,
  ): Promise<boolean> => {
    const deadline = clock() + pushWaitMs;
    for (;;) {
      const lock = takePushLock(settings.pushLocks, node);
      if (lock !== undefined) {
        try {
          if (networkRestriction(node, cause)) {
            return false;
          }
          const hold = networkHold(database, node);
          if (hold?.phase === 'verified') {
            advanceBarrier(
              database,
              hold,
              'failed',
              'The version changed. Check the new Agent connection again.',
              now(),
            );
          }
          updates.startStep(node, version, 1, attempt, cause, now());
          return true;
        } finally {
          lock.release();
        }
      }
      if (clock() >= deadline) {
        return false;
      }
      // oxlint-disable-next-line eslint/no-await-in-loop -- waiting for the push to end.
      await pause(Math.min(pollMs, 1000));
    }
  };

  /**
   * Whether the Node's last report names `attempt` and both programs at the version, from an
   * instance other than `oldInstance`, and the status call then answers 200 within `remainingMs`.
   */
  const succeeded = async (
    node: NodeIdentity,
    attempt: AttemptIdentity,
    oldInstance: InstanceIdentity | undefined,
    remainingMs: number,
  ): Promise<boolean> => {
    const report = reports.get(node);
    if (
      report === undefined ||
      !report.completedAttempts.includes(attempt) ||
      !bothAt(report.versions, version) ||
      (oldInstance !== undefined && report.instance === oldInstance)
    ) {
      return false;
    }
    const status = await statusOfAgent({
      calls,
      node,
      timeoutMs: Math.max(1, Math.min(remainingMs, agentCallTimeoutMs)),
    });
    return status?.node === node && status.version === version;
  };

  // The manifest of step 1: the binaries for `target` of each program the last report does not
  // show at the version, or of both. Undefined, with why, when the Hub has no build of one.
  const manifestFor = async (
    node: NodeIdentity,
    target: string,
    every: boolean,
  ): Promise<{ manifest: Omit<UpdateManifest, 'attempt'> } | { missing: string }> => {
    const versions = reports.get(node)?.versions;
    const manifest: Omit<UpdateManifest, 'attempt'> = { binaries: {}, target, version };
    for (const program of ['agent', 'cli'] as const) {
      if (!every && versions?.[program] === version) {
        continue;
      }
      // oxlint-disable-next-line eslint/no-await-in-loop -- each build is hashed once and kept.
      const file = await builds.file(program, target);
      if (file === undefined) {
        return {
          missing: `The Hub has no ${program === 'agent' ? 'Agent' : 'CLI'} build for ${target} at ${version} in ${builds.folder}.`,
        };
      }
      manifest.binaries[program] = { sha256: file.sha256, size: file.size };
    }
    return { manifest };
  };

  const helloRefused: StepResult = {
    detail:
      "The Agent refused the Hub's credential: it closed its Agent connection at the Hub's hello.",
    outcome: 'failed',
  };

  // Step 1: the update call over the Node's Agent connection, made again within the bound as
  // ADR-0041 and ADR-0054 allow, then the wait for the report naming the attempt. It is not reached
  // when the Hub knows no build target for the Node, when the Node has no connection open for calls
  // within `connectionWaitMs` of its start, or when its bound passes while the Node has none. It
  // fails when the Agent refuses the call with a reason that ends it, when the Agent closed its
  // connection at the hello, or when its bound passes while the connection is open for calls.
  const updateCallStep = async (
    node: NodeIdentity,
    attempt: AttemptIdentity,
  ): Promise<StepResult> => {
    const started = clock();
    const deadline = started + updateCallBoundMs;
    const remaining = (): number => deadline - clock();
    const target = updates.target(node)?.target;
    if (target === undefined) {
      return {
        detail: `The Hub does not know the build target of ${node}: its Agent names none, and the Hub has not reached the machine over SSH.`,
        outcome: 'unreached',
      };
    }
    const openBy = started + Math.min(waitForConnectionMs, updateCallBoundMs);
    while (!calls.openForCalls(node)) {
      if (calls.refusedHello(node)) {
        return helloRefused;
      }
      const left = openBy - clock();
      if (left <= 0) {
        return {
          detail: `${node} had no Agent connection open for calls within ${seconds(waitForConnectionMs)} of the step's start.`,
          outcome: 'unreached',
        };
      }
      // oxlint-disable-next-line eslint/no-await-in-loop -- waiting for the connection.
      await waitForConnection(node, Math.min(pollMs, left));
    }
    let answered = false;
    let every = false;
    let lastProblem = 'no answer came';
    let oldInstance: InstanceIdentity | undefined;
    while (remaining() > 0) {
      checkStopped();
      if (calls.refusedHello(node)) {
        return helloRefused;
      }
      if (!answered) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- one call at a time.
        const chosen = await manifestFor(node, target, every);
        if ('missing' in chosen) {
          return { detail: chosen.missing, outcome: 'failed' };
        }
        // oxlint-disable-next-line eslint/no-await-in-loop -- one call at a time.
        const outcome = await callUpdate(
          calls,
          node,
          { ...chosen.manifest, attempt },
          Math.max(1, remaining()),
        );
        switch (outcome.kind) {
          case 'accepted': {
            answered = true;
            if (outcome.staged.includes('agent')) {
              // The Agent restarts, so only a report from another instance counts.
              oldInstance = outcome.instance;
            }
            break;
          }
          case 'current': {
            answered = true;
            break;
          }
          case 'refused': {
            if (outcome.reason === 'not_at_version' && !every) {
              every = true;
              continue;
            }
            if (outcome.reason !== 'update_under_way' && outcome.reason !== 'download_failed') {
              return {
                detail: `The Agent refused the update call, ${outcome.reason}: ${outcome.detail}`,
                outcome: 'failed',
              };
            }
            lastProblem = `the Agent answered ${outcome.reason}: ${outcome.detail}`;
            // oxlint-disable-next-line eslint/no-await-in-loop -- the wait before calling again.
            await pause(retryMs, remaining());
            continue;
          }
          case 'version-refused': {
            return {
              detail: `The Agent refused the Hub's version on the update call: ${outcome.detail}`,
              outcome: 'failed',
            };
          }
          case 'not-reached': {
            if (calls.refusedHello(node)) {
              return helloRefused;
            }
            lastProblem = outcome.reason;
            // A call the connection could not take leaves it open for calls, and a wait for a
            // connection would then return at once: the step pauses, so it never calls again
            // without letting the Hub's other work run.
            if (calls.openForCalls(node)) {
              // oxlint-disable-next-line eslint/no-await-in-loop -- the wait before calling again.
              await pause(pollMs, remaining());
            } else {
              // oxlint-disable-next-line eslint/no-await-in-loop -- waiting for a connection.
              await waitForConnection(node, Math.min(retryMs, remaining()));
            }
            continue;
          }
          case 'no-answer': {
            lastProblem = outcome.reason;
            break;
          }
          default: {
            return outcome satisfies never;
          }
        }
      }
      // oxlint-disable-next-line eslint/no-await-in-loop -- the step waits for its report.
      if (await succeeded(node, attempt, oldInstance, remaining())) {
        return {
          detail: `A report named attempt ${attempt} with both programs at ${version}, and the Agent accepted the Hub's credential.`,
          outcome: 'succeeded',
        };
      }
      // oxlint-disable-next-line eslint/no-await-in-loop -- the wait before the next look.
      await pause(answered ? pollMs : retryMs, remaining());
    }
    if (calls.refusedHello(node)) {
      return helloRefused;
    }
    if (!calls.openForCalls(node)) {
      return {
        detail: `The bound of ${seconds(updateCallBoundMs)} passed while ${node} had no Agent connection open for calls: ${trimmed(lastProblem)}.`,
        outcome: 'unreached',
      };
    }
    return {
      detail: answered
        ? `No report named attempt ${attempt} with both programs at ${version}, and the Agent accepting the Hub's credential, within ${seconds(updateCallBoundMs)}.`
        : `The update call got no answer within ${seconds(updateCallBoundMs)}: ${trimmed(lastProblem)}.`,
      outcome: 'failed',
    };
  };

  // Step 2: the reinstall over SSH, then the wait for the report naming the attempt.
  const reinstallStep = async (
    node: NodeIdentity,
    attempt: AttemptIdentity,
  ): Promise<StepResult> => {
    if (reinstall === undefined) {
      return { detail: 'This Hub cannot reach the machine over SSH.', outcome: 'unreached' };
    }
    const deadline = clock() + reinstallBoundMs;
    const remaining = (): number => deadline - clock();
    const bound = AbortSignal.any([stopping.signal, AbortSignal.timeout(reinstallBoundMs)]);
    let placed: ReinstallResult;
    try {
      placed = await reinstall(node, attempt, bound);
    } catch (error) {
      placed = { detail: error instanceof Error ? error.message : String(error), kind: 'failed' };
    }
    checkStopped();
    if (placed.kind !== 'placed') {
      return { detail: placed.detail, outcome: placed.kind };
    }
    while (remaining() > 0) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- the step waits for its report.
      if (await succeeded(node, attempt, undefined, remaining())) {
        return {
          detail: `A report named attempt ${attempt} with both programs at ${version}, and the Agent accepted the Hub's credential.`,
          outcome: 'succeeded',
        };
      }
      // oxlint-disable-next-line eslint/no-await-in-loop -- the wait before the next look.
      await pause(pollMs, remaining());
    }
    return {
      detail: `The binaries were placed and the service started, but no report named attempt ${attempt} with both programs at ${version}, and the Agent accepting the Hub's credential, within ${seconds(reinstallBoundMs)}.`,
      outcome: 'failed',
    };
  };

  const runSteps = async (node: NodeIdentity, cause: UpdateCause): Promise<BringOutcome> => {
    const first = newAttemptIdentity();
    if (!(await startFirstStep(node, first, cause))) {
      return {
        kind: 'skipped',
        reason: networkRestriction(node, cause) ?? 'push-under-way',
      };
    }
    refreshBehind(node);
    const onlyCall = Boolean(networkBlock(database, node));
    const one = await updateCallStep(node, first);
    if (one.outcome === 'succeeded') {
      updates.endStep(node, 'succeeded', one.detail, 'current', now());
      refreshBehind(node);
      return { kind: 'current', step: 1 };
    }
    // A Node revoked, or to pair again, while step 1 ran gets no step 2 (ADR-0053, ADR-0054): the
    // Hub starts no step until it is paired again. Its record stays at step 1, which the next bring
    // after pairing starts over.
    const out = leftOut(node);
    if (out !== undefined) {
      updates.endStep(node, one.outcome, one.detail, onlyCall ? 'operator' : undefined, now());
      return { kind: 'skipped', reason: out };
    }
    if (onlyCall || networkBlock(database, node)) {
      updates.endStep(node, one.outcome, one.detail, 'operator', now());
      return {
        failures: [
          one.detail,
          'Network recovery forbids SSH reinstall. Restore a matching Hub or install a compatible Agent manually, preserving its state folder. Then verify again.',
        ],
        kind: 'operator',
      };
    }
    // Step 2 runs only for a Node the Hub holds an SSH route to. Without one it does not reach the
    // Node, which is no failure: a Node step 1 did not reach is offline, and one whose step 1 failed
    // is held for an operator.
    if (reinstall === undefined || routes.get(node) === undefined) {
      const state = one.outcome === 'unreached' ? 'offline' : 'operator';
      updates.endStep(node, one.outcome, one.detail, state, now());
      refreshBehind(node);
      return {
        failures: [
          one.detail,
          `The Hub holds no SSH route to the machine of ${node}, so step 2, the reinstall over SSH, did not run.`,
        ],
        kind: state,
      };
    }
    updates.endStep(node, one.outcome, one.detail, undefined, now());
    const second = newAttemptIdentity();
    updates.startStep(node, version, 2, second, cause, now());
    refreshBehind(node);
    const two = await reinstallStep(node, second);
    if (two.outcome === 'succeeded') {
      updates.endStep(node, 'succeeded', two.detail, 'current', now());
      refreshBehind(node);
      return { kind: 'current', step: 2 };
    }
    // Neither step reached a running Agent. The schedule retries even if SSH placed the binaries.
    const state =
      one.outcome === 'unreached' && two.outcome === 'unreached' ? 'offline' : 'operator';
    updates.endStep(node, two.outcome, two.detail, state, now());
    refreshBehind(node);
    return { failures: [one.detail, two.detail], kind: state };
  };

  return {
    bring: async (node, cause) => {
      if (stopping.signal.aborted) {
        return { kind: 'skipped', reason: 'stopped' };
      }
      const out = leftOut(node);
      if (out !== undefined) {
        return { kind: 'skipped', reason: out };
      }
      mkdirSync(settings.updateLocks, { mode: 0o700, recursive: true });
      const lock = takeExclusiveLock(join(settings.updateLocks, `${node}.lock`));
      if (lock === undefined) {
        return { kind: 'skipped', reason: 'under-way' };
      }
      try {
        const held = updates.get(node);
        // A step recorded under way while the runner holds the lock was left by a Hub that stopped.
        const left = held?.state === 'step-1' || held?.state === 'step-2';
        if (left && held.attempt !== undefined) {
          updates.endStep(
            node,
            'stopped',
            'The Hub stopped before the step ended.',
            networkBlock(database, node) ? 'operator' : undefined,
            now(),
          );
        }
        const reason = networkRestriction(node, cause);
        if (reason) {
          return { kind: 'skipped', reason };
        }
        if (cause !== 'operator' && !left) {
          if (held?.version === version && held.state === 'operator') {
            return { kind: 'skipped', reason: 'held' };
          }
          if (knownAtVersion(reports.get(node)?.versions, calls.agentVersion(node), version)) {
            return { kind: 'skipped', reason: 'at-version' };
          }
        }
        return await runSteps(node, cause);
      } catch (error) {
        if (!(error instanceof StoppedError)) {
          throw error;
        }
        if (updates.get(node)?.attempt !== undefined) {
          updates.endStep(
            node,
            'stopped',
            'The Hub stopped before the step ended.',
            networkBlock(database, node) ? 'operator' : undefined,
            now(),
          );
        }
        return { kind: 'stopped' };
      } finally {
        lock.release();
      }
    },
    stop: () => {
      stopping.abort();
    },
  };
}

// A reason without its closing full stop, to sit inside a sentence.
const trimmed = (reason: string): string => reason.replace(/\.$/u, '');

// A bound in words, such as `15 minutes` or `90 seconds`.
function seconds(ms: number): string {
  const whole = Math.round(ms / 1000);
  return whole % 60 === 0 && whole >= 120
    ? `${String(whole / 60)} minutes`
    : `${String(whole)} seconds`;
}
