import { existsSync, lstatSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { changeGrace, changeTimeout, changeWait } from '@handspike/api/changes.js';
import { reply } from '@handspike/api/inventory.js';
import type { InventoryCommand } from '@handspike/api/inventory.js';
import { takeExclusiveLock } from '@handspike/service/exclusive-lock.js';
import { savePrivate } from '@handspike/service/private-file.js';
import { z } from 'zod';

import { needsRoot, refusal } from './approvals.js';
import type { PrivilegedPaths } from './approvals.js';
import { helperRequest, secondsUp, tooLate } from './root-helper.js';
import { finishPrograms, lastStillRuns, rememberUnit } from './service-unit.js';
import { accountId, answerTo, runWorker } from './worker.js';
import type { WorkerHost } from './worker.js';

const lastResult = 'last.json';
const unknownIds = 'unknown.json';

/** Refuse a socket that others than its owner can open, or whose owner also runs recipes. */
async function openToOthers(host: WorkerHost, { socket }: PrivilegedPaths, account: string) {
  try {
    const info = lstatSync(socket);
    const recipes = await accountId(host, account);
    return (
      !info.isSocket() || (info.mode & 0o077) !== 0 || recipes === undefined || recipes === info.uid
    );
  } catch {
    return true;
  }
}

type Helper = {
  /** Root names the recipe account in the service unit, because a request could name any. */
  account: string;
  /** How long the programs of a stopped change have to end, in milliseconds. */
  graceMs?: number;
  paths: PrivilegedPaths;
  /** The control group of this helper and of every program that its change starts. */
  unit: string;
};

/**
 * Answer one request of the Agent, as root. Everything in the request is a claim, except the code,
 * whose digest it computes itself. Nothing of the recipe is loaded before every check has passed.
 */
export async function answerPrivileged(
  host: WorkerHost,
  helper: Helper,
  raw: string,
  signal: AbortSignal,
): Promise<string> {
  const { paths } = helper;
  const request = helperRequest.parse(JSON.parse(raw));
  mkdirSync(paths.held, { mode: 0o700, recursive: true });
  const takeLock = () => takeExclusiveLock(join(paths.held, 'lock'));
  const within = (ms: number) => AbortSignal.any([signal, AbortSignal.timeout(ms)]);
  if ('collect' in request) {
    return collectLast(paths, takeLock, request.collect, within(changeWait - 2000));
  }
  const { deadline, ...task } = request;
  const left = Math.min((deadline - secondsUp()) * 1000 - 1000, changeTimeout - 2000);
  const startBefore = performance.now() + left;
  return left > 0
    ? apply(host, helper, takeLock, task, { startBefore, stop: within(left + changeGrace) })
    : answerTo(task, { kind: 'blocked', reason: tooLate });
}

/**
 * Every request that was reported as unknown since the Node started. The Hub plans again after such
 * an answer, and nothing tells how long the process that has the request may still wait.
 */
function reportedUnknown({ held }: PrivilegedPaths): Set<string> {
  const file = join(held, unknownIds);
  const text = existsSync(file) ? readFileSync(file, 'utf8') : '[]';
  return new Set(z.array(z.string()).parse(JSON.parse(text)));
}

/** The answer to the last change when it is this one. */
function answerOfLast({ held }: PrivilegedPaths, id: string) {
  try {
    const text = readFileSync(join(held, lastResult), 'utf8');
    return reply.parse(JSON.parse(text)).id === id ? text : undefined;
  } catch {
    return undefined;
  }
}

/** The result of the last change, once it has ended. */
async function collectLast(
  paths: PrivilegedPaths,
  takeLock: () => ReturnType<typeof takeExclusiveLock>,
  id: string,
  stop: AbortSignal,
) {
  const notInTime = 'The change did not end in time';
  let lock = takeLock();
  while (!lock && !stop.aborted) {
    // The change that holds the lock is the one asked for, or an answer is not possible yet.
    // eslint-disable-next-line no-await-in-loop
    await Bun.sleep(100);
    lock = takeLock();
  }
  if (!lock) {
    throw new Error(notInTime);
  }
  try {
    const text = answerOfLast(paths, id);
    if (text !== undefined) {
      return text;
    }
    // Its helper may be gone while its programs still run. The Hub plans again after this answer.
    while (lastStillRuns(paths.held)) {
      if (stop.aborted) {
        throw new Error(notInTime);
      }
      // eslint-disable-next-line no-await-in-loop
      await Bun.sleep(100);
    }
    // The process that has this request may not have come to run yet. It must not start afterwards.
    savePrivate(paths.held, unknownIds, JSON.stringify([...reportedUnknown(paths).add(id)]));
    return JSON.stringify({ id, unknown: true });
  } finally {
    lock.release();
  }
}

/** The steps that a request may carry out as root: a reviewed apply, or one item of a task. */
function stepsOf({ change, task }: InventoryCommand) {
  if (!task) {
    return change?.reviewed;
  }
  return change || task.preview || !task.item ? undefined : [task.item];
}

async function apply(
  host: WorkerHost,
  { account, graceMs = 60_000, paths, unit }: Helper,
  takeLock: () => ReturnType<typeof takeExclusiveLock>,
  request: InventoryCommand,
  { startBefore, stop }: { startBefore: number; stop: AbortSignal },
) {
  const refuse = (reason: string) => answerTo(request, { kind: 'blocked', reason });
  const steps = stepsOf(request);
  if (!steps || !needsRoot(steps)) {
    return refuse('Only a reviewed apply or an item of a task that is privileged can run as root.');
  }
  if (request.authority.account !== account) {
    return refuse('The service unit of the root helper names another recipe account.');
  }
  // Before anything that waits, so that the next Agent finds this change running and not unknown.
  const lock = takeLock();
  if (!lock) {
    return refuse('Another privileged change is running on this Node. Plan again when it ended.');
  }
  try {
    // The Hub sends the actions of a task without a pause, so the programs of the last one may
    // still be ending. An apply is one request, which the operator can repeat.
    while (request.task && lastStillRuns(paths.held) && performance.now() < startBefore) {
      if (stop.aborted) {
        break;
      }
      // eslint-disable-next-line no-await-in-loop
      await Bun.sleep(100);
    }
    if (lastStillRuns(paths.held)) {
      return refuse(
        'Programs of the last privileged change still run on this Node. Plan again when they ended.',
      );
    }
    if (reportedUnknown(paths).has(request.id)) {
      return refuse('This change started too late. Its result was already reported as lost.');
    }
    if (await openToOthers(host, paths, account)) {
      return refuse('Accounts other than the one of the Agent can reach the root helper.');
    }
    const reason = refusal(paths, request.code, steps, request.task?.name);
    if (reason) {
      return refuse(reason);
    }
    const startWithin = startBefore - performance.now();
    if (startWithin <= 0) {
      return refuse(tooLate);
    }
    rememberUnit(paths.held, unit);
    const conditions = { privileged: { uid: paths.owner }, startWithin };
    const result = await runWorker(host, request, conditions, stop);
    if (result === null) {
      // The recipe is gone, and its package tool may still work.
      await finishPrograms(unit, stop, graceMs);
    }
    const answer = answerTo(request, result);
    // The Agent may be gone. The next one asks for this.
    savePrivate(paths.held, lastResult, answer);
    return answer;
  } finally {
    lock.release();
  }
}
