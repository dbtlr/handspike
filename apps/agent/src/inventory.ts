import { collect, permission, command } from '@handspike/api/inventory.js';
import type { InventoryCommand } from '@handspike/api/inventory.js';
import type { Host } from '@loomcli/core';
import { z } from 'zod';

import { needsRoot, privilegedPaths, refusal } from './approvals.js';
import type { PrivilegedPaths } from './approvals.js';
import { askHelper, hasOwnAccount, helperProblem, sharedAccount } from './root-helper.js';
import { answerTo, limitOf, runWorker } from './worker.js';

type Result = Awaited<ReturnType<typeof runWorker>>;
const blocked = (reason: string): Result => ({ kind: 'blocked', reason });

export function inventoryRunner(
  host: Pick<Host, 'platform' | 'program' | 'spawn'>,
  account: string,
  sudo: boolean,
  allowApply = false,
  allowScheduled = false,
  paths: PrivilegedPaths = privilegedPaths,
) {
  const permit = permission.parse({
    account,
    allowApply: allowApply || undefined,
    allowScheduled: allowScheduled || undefined,
    os: host.platform,
  });
  const message = z.union([collect, command]);
  // One command at a time. A stopped one may still be ending when the next connection sends another.
  let last: Promise<unknown> = Promise.resolve();
  /** The Hub may never have saved a result it was sent, so keep it until a newer action. */
  let kept: { answer: Promise<string>; id: string } | undefined;
  function permitted({ change, task }: InventoryCommand) {
    if (change?.reviewed || task?.item || task?.schedule) {
      return allowApply && (allowScheduled || !task?.schedule);
    }
    return true;
  }
  /** A privileged change outlives the Agent that sent it, so its result may wait in the helper. */
  async function collectFromHelper(id: string, signal: AbortSignal) {
    const unknown = JSON.stringify({ id, unknown: true });
    // Whatever the options of this Agent are, the helper may still run the change.
    if (helperProblem(paths.socket)) {
      return unknown;
    }
    const answer = await askHelper(
      paths.socket,
      { id, text: JSON.stringify({ collect: id }) },
      signal,
    );
    if (answer === 'after') {
      // The change may still run, so this must not read as a lost result, which allows a new plan.
      throw new Error('No answer from the root helper');
    }
    return answer === 'before' ? unknown : JSON.stringify(answer);
  }
  /** An action already sent outlives its connection, so a brief loss never kills an upgrade. */
  async function run(raw: unknown, connected: AbortSignal, serving: AbortSignal = connected) {
    const task = message.parse(raw);
    if ('collect' in task) {
      return kept?.id === task.collect ? kept.answer : collectFromHelper(task.collect, connected);
    }
    const acts = Boolean(task.task?.item ?? task.change?.reviewed);
    const previous = last;
    const answer = (async () => {
      await previous;
      return answerTo(task, await invoke(task, acts ? serving : connected));
    })();
    last = answer;
    if (acts) {
      kept = { answer, id: task.id };
    }
    return answer;
  }
  async function invoke(task: InventoryCommand, signal: AbortSignal): Promise<Result> {
    if (
      !permitted(task) ||
      signal.aborted ||
      permit.os !== task.authority.os ||
      permit.account !== task.authority.account
    ) {
      return null;
    }
    const stop = AbortSignal.any([signal, AbortSignal.timeout(limitOf(task) - 1000)]);
    if (needsRoot(task.change?.reviewed)) {
      return applyAsRoot(task, stop);
    }
    // The recipe helper trusts this Agent's own permission, never the Hub's claim.
    const own = task.task ? { ...task, task: { ...task.task, allowApply } } : task;
    const result = await runWorker(host, own, { account: sudo ? account : undefined }, stop);
    if (result && 'kind' in result && result.kind === 'planned' && needsRoot(result.steps)) {
      const { steps } = result;
      const reason = (await cannotUseHelper()) ?? refusal(paths, task.code, steps);
      // Keep what else the recipe answered, such as the lost steps that it confirmed.
      return reason ? { ...result, kind: 'blocked', reason } : result;
    }
    return result;
  }
  async function cannotUseHelper() {
    const own = await hasOwnAccount(host, account, sudo);
    return own ? helperProblem(paths.socket) : sharedAccount;
  }
  /** The helper decides for itself. Without it nothing runs, and never under the recipe account. */
  async function applyAsRoot(task: InventoryCommand, stop: AbortSignal): Promise<Result> {
    const problem = await cannotUseHelper();
    if (problem) {
      return blocked(problem);
    }
    const answer = await askHelper(paths.socket, { id: task.id, text: JSON.stringify(task) }, stop);
    if (answer === 'before') {
      return blocked(
        stop.aborted
          ? 'The change did not reach the root helper in time.'
          : 'Cannot reach the root helper of this Node.',
      );
    }
    return answer === 'after' || 'unknown' in answer ? null : answer.result;
  }
  return { permit, run };
}
export type InventoryRunner = ReturnType<typeof inventoryRunner>;
