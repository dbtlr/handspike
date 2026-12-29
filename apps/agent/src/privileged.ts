import { existsSync, lstatSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { changeTimeout } from '@handspike/api/changes.js';
import { reply } from '@handspike/api/inventory.js';
import type { InventoryCommand } from '@handspike/api/inventory.js';
import { takeExclusiveLock } from '@handspike/service/exclusive-lock.js';
import { savePrivate } from '@handspike/service/private-file.js';
import { z } from 'zod';

import { needsRoot, refusal } from './approvals.js';
import type { PrivilegedPaths } from './approvals.js';
import { helperRequest, secondsUp, tooLate } from './root-helper.js';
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

/**
 * Answer one request of the Agent, as root. Everything in the request is a claim, except the code,
 * whose digest it computes itself. Nothing of the recipe is loaded before every check has passed.
 */
export async function answerPrivileged(
  host: WorkerHost,
  /** Root names the recipe account in the service unit, because a request could name any. */
  { account, paths }: { account: string; paths: PrivilegedPaths },
  raw: string,
  signal: AbortSignal,
): Promise<string> {
  const request = helperRequest.parse(JSON.parse(raw));
  mkdirSync(paths.held, { mode: 0o700, recursive: true });
  const takeLock = () => takeExclusiveLock(join(paths.held, 'lock'));
  // Answer before the Agent and the Hub stop waiting for it.
  const longest = changeTimeout - 2000;
  const within = (ms: number) => AbortSignal.any([signal, AbortSignal.timeout(ms)]);
  if ('collect' in request) {
    return collectLast(paths, takeLock, request.collect, within(longest));
  }
  const { deadline, ...task } = request;
  const left = (deadline - secondsUp()) * 1000 - 1000;
  return left > 0
    ? apply(host, { account, paths }, takeLock, task, within(Math.min(left, longest)))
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
  let lock = takeLock();
  while (!lock && !stop.aborted) {
    // The change that holds the lock is the one asked for, or an answer is not possible yet.
    // eslint-disable-next-line no-await-in-loop
    await Bun.sleep(100);
    lock = takeLock();
  }
  if (!lock) {
    throw new Error('The change did not end in time');
  }
  try {
    const text = answerOfLast(paths, id);
    if (text !== undefined) {
      return text;
    }
    // The process that has this request may not have come to run yet. It must not start afterwards.
    savePrivate(paths.held, unknownIds, JSON.stringify([...reportedUnknown(paths).add(id)]));
    return JSON.stringify({ id, unknown: true });
  } finally {
    lock.release();
  }
}

async function apply(
  host: WorkerHost,
  { account, paths }: { account: string; paths: PrivilegedPaths },
  takeLock: () => ReturnType<typeof takeExclusiveLock>,
  request: InventoryCommand,
  stop: AbortSignal,
) {
  const refuse = (reason: string) => answerTo(request, { kind: 'blocked', reason });
  const reviewed = request.change?.reviewed;
  if (request.task || !reviewed || !needsRoot(reviewed)) {
    return refuse('Only a reviewed apply with a privileged step can run as root.');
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
    if (reportedUnknown(paths).has(request.id)) {
      return refuse('This change started too late. Its result was already reported as lost.');
    }
    if (await openToOthers(host, paths, account)) {
      return refuse('Accounts other than the one of the Agent can reach the root helper.');
    }
    const reason = refusal(paths, request.code, reviewed);
    if (reason) {
      return refuse(reason);
    }
    const privileged = { uid: paths.owner };
    const answer = answerTo(request, await runWorker(host, request, { privileged }, stop));
    // The Agent may be gone. The next one asks for this.
    savePrivate(paths.held, lastResult, answer);
    return answer;
  } finally {
    lock.release();
  }
}
