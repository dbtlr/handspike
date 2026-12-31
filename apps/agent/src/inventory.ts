import { changeWait } from '@handspike/api/changes.js';
import { collect, permission, command } from '@handspike/api/inventory.js';
import type { InventoryCommand } from '@handspike/api/inventory.js';
import type { Host } from '@loomcli/core';
import { z } from 'zod';

import { needsRoot, privilegedPaths, refusal } from './approvals.js';
import type { PrivilegedPaths } from './approvals.js';
import {
  askHelper,
  hasOwnAccount,
  helperProblem,
  secondsUp,
  sharedAccount,
  tooLate,
} from './root-helper.js';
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
  /**
   * A privileged change outlives the Agent that sent it, so its result may wait in the helper,
   * whatever the options of this Agent are. The change may still run or start, so only the helper
   * can say that it is unknown, which allows a new plan. Ask until it answers.
   */
  async function collectFromHelper(id: string, connected: AbortSignal) {
    const stop = AbortSignal.any([connected, AbortSignal.timeout(changeWait - 1000)]);
    const text = JSON.stringify({ collect: id });
    while (!stop.aborted) {
      const answer = helperProblem(paths.socket)
        ? 'before'
        : // eslint-disable-next-line no-await-in-loop
          await askHelper(paths.socket, { id, text }, stop);
      if (typeof answer === 'object') {
        return JSON.stringify(answer);
      }
      // eslint-disable-next-line no-await-in-loop
      await Bun.sleep(1000);
    }
    throw new Error('No answer from the root helper');
  }
  /** An action already sent outlives its connection, so a brief loss never kills an upgrade. */
  async function run(raw: unknown, connected: AbortSignal, serving: AbortSignal = connected) {
    const task = message.parse(raw);
    if ('collect' in task) {
      if (kept?.id === task.collect) {
        return kept.answer;
      }
      return task.privileged
        ? collectFromHelper(task.collect, connected)
        : JSON.stringify({ id: task.collect, unknown: true });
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
    const limit = limitOf(task) - 1000;
    const stop = AbortSignal.any([signal, AbortSignal.timeout(limit)]);
    // The recipe helper trusts this Agent's own permission, never the Hub's claim.
    const own = task.task ? { ...task, task: { ...task.task, allowApply } } : task;
    if (needsRoot(task.task?.item ? [task.task.item] : task.change?.reviewed)) {
      const request = { ...own, deadline: secondsUp() + limit / 1000 };
      const wait = AbortSignal.any([signal, AbortSignal.timeout(changeWait - 1000)]);
      return applyAsRoot(request, { stop, wait });
    }
    const result = await runWorker(host, own, { account: sudo ? account : undefined }, stop);
    if (result && 'kind' in result && result.kind === 'planned' && needsRoot(result.steps)) {
      const { steps } = result;
      const reason = (await cannotUseHelper()) ?? refusal(paths, task.code, steps);
      // Keep what else the recipe answered, such as the lost steps that it confirmed.
      return reason ? { ...result, kind: 'blocked', reason } : result;
    }
    if (task.task && result && 'kind' in result && result.kind === 'items') {
      const marked = result.items.filter((item) => item.privileged);
      const reason = marked.length
        ? ((await cannotUseHelper()) ?? refusal(paths, task.code, marked, task.task.name))
        : undefined;
      return reason ? blocked(reason) : result;
    }
    return result;
  }
  async function cannotUseHelper() {
    const own = await hasOwnAccount(host, account, sudo);
    return own ? helperProblem(paths.socket) : sharedAccount;
  }
  /** The helper decides for itself. Without it nothing runs, and never under the recipe account. */
  async function applyAsRoot(
    task: InventoryCommand & { deadline: number },
    /** `stop` ends the time to start the change, and `wait` the time for its result. */
    { stop, wait }: { stop: AbortSignal; wait: AbortSignal },
  ): Promise<Result> {
    const problem = await cannotUseHelper();
    if (problem) {
      return blocked(problem);
    }
    if (stop.aborted) {
      return blocked(tooLate);
    }
    const answer = await askHelper(paths.socket, { id: task.id, text: JSON.stringify(task) }, wait);
    if (answer === 'before') {
      return blocked('Cannot reach the root helper of this Node.');
    }
    return answer === 'after' || 'unknown' in answer ? null : answer.result;
  }
  return { permit, run };
}
export type InventoryRunner = ReturnType<typeof inventoryRunner>;
