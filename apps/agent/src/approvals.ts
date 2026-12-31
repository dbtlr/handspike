import { chmodSync, lstatSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import type { Step } from '@handspike/api/changes.js';
import { bundleDigest } from '@handspike/service/bundle-digest.js';
import { takeExclusiveLock } from '@handspike/service/exclusive-lock.js';
import { savePrivate } from '@handspike/service/private-file.js';
import { z } from 'zod';

/** Fixed, because whoever chooses these paths decides what runs as root. */
export const privilegedPaths = {
  approvals: '/etc/handspike/approvals.json',
  /** The lock and the last result of the root helper, and the requests it reported as unknown. */
  held: '/run/handspike',
  /** The only account that may own them: root. */
  owner: 0,
  socket: '/run/handspike-privileged.sock',
};
export type PrivilegedPaths = typeof privilegedPaths;

export const digest = z.string().regex(/^[0-9a-f]{64}$/u);
const approval = z.strictObject({
  actions: z.array(z.string().min(1)).min(1),
  approvedAt: z.iso.datetime(),
  bundle: digest,
  /** The tasks that may use the actions without a review. An older list names none. */
  tasks: z.array(z.string().min(1)).default([]),
});
const list = z.record(z.string().min(1), approval);
export type Approvals = z.infer<typeof list>;

function trusted(path: string, owner: number) {
  const { mode, uid } = lstatSync(path);
  return uid === owner && !(mode & 0o022);
}

/** Read the list. It throws for one that anyone but its owner could have written. */
export function readApprovals({ approvals, owner }: PrivilegedPaths): Approvals {
  try {
    if (!trusted(dirname(approvals), owner) || !trusted(approvals, owner)) {
      throw new Error('Not owned by root alone');
    }
    return list.parse(JSON.parse(readFileSync(approvals, 'utf8')));
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      return {};
    }
    throw error;
  }
}

function save({ approvals }: PrivilegedPaths, next: Approvals) {
  savePrivate(dirname(approvals), 'approvals.json', JSON.stringify(next, null, 2));
  // The umask of the operator's shell must not decide who can read the list.
  chmodSync(approvals, 0o644);
}

/** Another command changes the list, and one of the two changes would be lost. */
export class ListBusyError extends Error {
  override name = 'ListBusyError';
}

/** Read and change the list alone, so that no other command puts back what this one removes. */
function changeList<T>(paths: PrivilegedPaths, edit: (current: Approvals) => T): T {
  const directory = dirname(paths.approvals);
  if (mkdirSync(directory, { recursive: true })) {
    chmodSync(directory, 0o755);
  }
  if (!trusted(directory, paths.owner)) {
    throw new Error('Not owned by root alone');
  }
  const lock = takeExclusiveLock(join(directory, 'lock'));
  if (!lock) {
    throw new ListBusyError();
  }
  try {
    return edit(readApprovals(paths));
  } finally {
    lock.release();
  }
}

/** Approve one bundle under a name, in place of what that name approved. Returns a name that already holds it. */
export function approve(
  paths: PrivilegedPaths,
  name: string,
  { actions, bundle, tasks }: { actions: string[]; bundle: string; tasks: string[] },
): string | undefined {
  return changeList(paths, (current) => {
    const holder = Object.keys(current).find((k) => k !== name && current[k]!.bundle === bundle);
    if (!holder) {
      const approvedAt = new Date().toISOString();
      const entry = {
        actions: [...new Set(actions)],
        approvedAt,
        bundle,
        tasks: [...new Set(tasks)],
      };
      save(paths, list.parse({ ...current, [name]: entry }));
    }
    return holder;
  });
}

/** Returns false when nothing was approved under that name. */
export function withdraw(paths: PrivilegedPaths, name: string) {
  return changeList(paths, (current) => {
    if (!Object.hasOwn(current, name)) {
      return false;
    }
    save(paths, Object.fromEntries(Object.entries(current).filter(([key]) => key !== name)));
    return true;
  });
}

/** Whether work with these steps or items goes through the root helper. */
export const needsRoot = (steps: Step[] | undefined) =>
  steps?.some((s) => s.privileged && s.action !== null) === true;

/** Why this Node does not let this code carry out these steps as root, for a review or for a task. */
export function refusal(
  paths: PrivilegedPaths,
  code: string,
  steps: Step[],
  task?: string,
): string | undefined {
  let approvals: Approvals;
  try {
    approvals = readApprovals(paths);
  } catch {
    return 'The approval list of this Node is unreadable, or others than root can change it.';
  }
  const received = bundleDigest(code);
  const held = Object.values(approvals).find((entry) => entry.bundle === received);
  const advice = `Its SHA-256 is ${received}. Compare it with handspike-hub bundle before you approve it on the Node.`;
  if (!held) {
    return `This Node has not approved this recipe code to act as root. ${advice}`;
  }
  const missing = new Set(
    steps.flatMap(({ action }) => (action && !held.actions.includes(action) ? [action] : [])),
  );
  if (missing.size) {
    return `This Node approved this recipe code, but not for: ${[...missing].join(', ').slice(0, 200)}. ${advice}`;
  }
  return task === undefined || held.tasks.includes(task)
    ? undefined
    : `This Node approved this recipe code, but not for the task ${task.slice(0, 100)} without a review. ${advice}`;
}
