import type { Database } from 'bun:sqlite';
import { once } from 'node:events';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

import { newAttemptIdentity } from '@handspike/api/identity.js';
import type { AttemptIdentity, InstanceIdentity, NodeIdentity } from '@handspike/api/identity.js';
import type { BinaryName, UpdateManifest } from '@handspike/api/update.js';
import { takeExclusiveLock } from '@handspike/service/exclusive-lock.js';

import { takePushLock } from '../apply/push-lock.js';
import { behindStore } from '../database/behind.js';
import { nodeCredentials } from '../database/credentials.js';
import { hubCredentials } from '../database/hub-credentials.js';
import { lastReports } from '../database/stores.js';
import { updateStore } from '../database/updates.js';
import type { AttemptOutcome, UpdateCause, UpdateStep } from '../database/updates.js';
import { agentCallTimeoutMs } from '../runs/agent-client.js';
import type { AgentCallTarget, Fetch } from '../runs/agent-client.js';
import type { Builds } from './builds.js';
import { callStatus, callUpdate } from './client.js';
import { describeUpdate, notAtVersionDetail } from './describe.js';

// The Hub brings a Node's Agent and CLI to its own version (ADR-0040, ADR-0041): step 1, the update
// call, then step 2, the reinstall over SSH, each inside its bound, then step 3, the operator. One
// runner works one Node at a time, under the Node's update lock, which `node update` in another
// process takes as well. A step succeeds only when, inside its bound, the Node's last report names
// the step's attempt and both programs at the Hub's version, and then the Agent's status call
// answers 200, which confirms the Agent accepts the Hub's credential (ADR-0053). The Hub learns of
// reports through its database, which the service writes, so the runner reads the database until
// the bound passes.

/** Step 1's bound when `--update-call-bound` names none: 15 minutes. */
export const defaultUpdateCallBoundMs = 15 * 60 * 1000;

/** Step 2's bound when `--reinstall-bound` names none: 10 minutes. */
export const defaultReinstallBoundMs = 10 * 60 * 1000;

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
  /** Step 2's work; without it step 2 fails at once. */
  readonly reinstall?: Reinstall;
  readonly fetch?: Fetch;
  /** How often the runner reads the database for the report a step waits for. */
  readonly pollMs?: number;
  /** The wait before an update call is made again after no answer or `update_under_way`. */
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
  | 'no-agent-address'
  /** The last report names both programs at the Hub's version. */
  | 'at-version'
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

export function updateRunner(settings: UpdateRunnerSettings): UpdateRunner {
  const {
    builds,
    clock = () => performance.now(),
    database,
    fetch = globalThis.fetch,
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
  const credentials = nodeCredentials(database);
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

  // Where to call the Node's Agent, read afresh for each call, or undefined when the Hub cannot.
  const targetFor = (node: NodeIdentity, timeoutMs: number): AgentCallTarget | undefined => {
    const paired = credentials.node(node);
    const credential = hubCredential.get(node);
    if (
      paired === undefined ||
      paired.revokedAt !== undefined ||
      paired.agentOrigin === undefined ||
      credential === undefined
    ) {
      return undefined;
    }
    return { agentOrigin: paired.agentOrigin, credential, fetch, timeoutMs, version };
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
    const target = targetFor(node, Math.max(1, Math.min(remainingMs, agentCallTimeoutMs)));
    if (target === undefined) {
      return false;
    }
    const status = await callStatus(target, node);
    return status.kind === 'confirmed' && status.version === version;
  };

  // The binaries step 1 carries: each program the last report does not show at the version, or
  // both. Undefined, with why, when the Hub has no build for the Node's target.
  const binariesFor = async (
    node: NodeIdentity,
    every: boolean,
  ): Promise<
    | { manifest: Omit<UpdateManifest, 'attempt'>; files: Partial<Record<BinaryName, string>> }
    | { missing: string }
  > => {
    const target = updates.target(node)?.target;
    if (target === undefined) {
      return {
        missing: `The Hub does not know the build target of ${node}: its Agent names none, and the Hub has not reached the machine over SSH.`,
      };
    }
    const versions = reports.get(node)?.versions;
    const manifest: Omit<UpdateManifest, 'attempt'> = { binaries: {}, target, version };
    const files: Partial<Record<BinaryName, string>> = {};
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
      files[program] = file.path;
    }
    return { files, manifest };
  };

  // Step 1: the update call, made again within the bound as ADR-0041 allows, then the wait for the
  // report naming the attempt.
  const updateCallStep = async (
    node: NodeIdentity,
    attempt: AttemptIdentity,
  ): Promise<StepResult> => {
    const deadline = clock() + updateCallBoundMs;
    const remaining = (): number => deadline - clock();
    let answered = false;
    let every = false;
    let reached = false;
    let lastProblem = 'no answer came';
    let oldInstance: InstanceIdentity | undefined;
    while (remaining() > 0) {
      checkStopped();
      if (!answered) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- one call at a time.
        const chosen = await binariesFor(node, every);
        if ('missing' in chosen) {
          return { detail: chosen.missing, outcome: 'failed' };
        }
        const target = targetFor(node, Math.max(1, remaining()));
        if (target === undefined) {
          return {
            detail: `${node} is no longer paired, or has no Agent address.`,
            outcome: 'failed',
          };
        }
        // oxlint-disable-next-line eslint/no-await-in-loop -- one call at a time.
        const outcome = await callUpdate(target, { ...chosen.manifest, attempt }, chosen.files);
        // Only a response shows the Agent was reached: a call that timed out or broke off may
        // have met a machine that drops packets (ADR-0040's offline Node).
        if (
          outcome.kind !== 'not-reached' &&
          (outcome.kind !== 'no-answer' || outcome.status !== undefined)
        ) {
          reached = true;
        }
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
            if (outcome.reason !== 'update_under_way') {
              return {
                detail: `The Agent refused the update call, ${outcome.reason}: ${outcome.detail}`,
                outcome: 'failed',
              };
            }
            lastProblem = `the Agent answered update_under_way: ${outcome.detail}`;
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
          case 'credential-refused': {
            return {
              detail: "The Agent refused the Hub's credential on the update call.",
              outcome: 'failed',
            };
          }
          case 'not-reached':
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
    if (!reached) {
      return {
        detail: `No call got a response from the Agent within ${seconds(updateCallBoundMs)}: ${lastProblem}.`,
        outcome: 'unreached',
      };
    }
    return {
      detail: answered
        ? `No report named attempt ${attempt} with both programs at ${version}, and the Agent accepting the Hub's credential, within ${seconds(updateCallBoundMs)}.`
        : `The update call got no answer within ${seconds(updateCallBoundMs)}: ${lastProblem}.`,
      outcome: 'failed',
    };
  };

  // Step 2: the reinstall over SSH, then the wait for the report naming the attempt.
  const reinstallStep = async (
    node: NodeIdentity,
    attempt: AttemptIdentity,
  ): Promise<StepResult> => {
    if (reinstall === undefined) {
      return { detail: 'This Hub cannot reach the machine over SSH.', outcome: 'failed' };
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
      return { kind: 'skipped', reason: 'push-under-way' };
    }
    refreshBehind(node);
    const one = await updateCallStep(node, first);
    if (one.outcome === 'succeeded') {
      updates.endStep(node, 'succeeded', one.detail, 'current', now());
      refreshBehind(node);
      return { kind: 'current', step: 1 };
    }
    updates.endStep(node, one.outcome, one.detail, undefined, now());
    // A Node revoked while step 1 ran gets no step 2 (ADR-0053): the Hub starts no step until it is
    // paired again. Its record stays at step 1, which the next bring after pairing starts over.
    if (credentials.node(node)?.revokedAt !== undefined) {
      return { kind: 'skipped', reason: 'not-paired' };
    }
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
      const paired = credentials.node(node);
      if (paired === undefined || paired.revokedAt !== undefined) {
        return { kind: 'skipped', reason: 'not-paired' };
      }
      if (paired.agentOrigin === undefined) {
        return { kind: 'skipped', reason: 'no-agent-address' };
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
            undefined,
            now(),
          );
        }
        if (cause !== 'operator' && !left) {
          if (held?.version === version && held.state === 'operator') {
            return { kind: 'skipped', reason: 'held' };
          }
          if (bothAt(reports.get(node)?.versions, version)) {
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
            undefined,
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

// A bound in words, such as `15 minutes` or `90 seconds`.
function seconds(ms: number): string {
  const whole = Math.round(ms / 1000);
  return whole % 60 === 0 && whole >= 120
    ? `${String(whole / 60)} minutes`
    : `${String(whole)} seconds`;
}
