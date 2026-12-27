import { resolve } from 'node:path';

import type { Host } from './host.ts';
import { ownsMachine } from './machines.ts';

const CHECKOUT = resolve(import.meta.dirname, '../../..');

/** Where the rig of a checkout keeps its state, unless a caller names another directory. */
function defaultStateDir(checkout: string): string {
  return resolve(checkout, '.scratch/test-rig');
}

export const DEFAULT_STATE_DIR = defaultStateDir(CHECKOUT);

/** The checkouts of this repository on the Mac, or none when git cannot say. */
async function checkouts(host: Host): Promise<string[]> {
  try {
    const result = await host.run(['git', '-C', CHECKOUT, 'worktree', 'list', '--porcelain', '-z']);
    if (result.code !== 0) {
      return [];
    }
    // An empty line ends each checkout. Git marks one whose folder is gone as prunable.
    return result.stdout
      .split('\0\0')
      .map((entry) => entry.split('\0'))
      .filter((lines) => !lines.some((line) => /^prunable(?: |$)/u.test(line)))
      .flatMap((lines) => lines.filter((line) => line.startsWith('worktree ')))
      .map((line) => line.slice('worktree '.length));
  } catch {
    // The owner is only advice in a message, so a Mac without git still gets the message.
    return [];
  }
}

/**
 * Name test machines that this state directory does not own, each with the checkout that started it,
 * and say what to do about them. A checkout is known by its default state directory alone, so a
 * test that keeps its state elsewhere, a removed checkout, and another clone have no known owner.
 */
export async function describeOthers(host: Host, names: readonly string[]): Promise<string> {
  const known = await checkouts(host);
  const owners = names.map((name) =>
    known.find((checkout) => ownsMachine(defaultStateDir(checkout), name)),
  );
  const listed = names.map((name, index) => {
    const owner = owners[index];
    return `${name} (${owner === undefined ? 'owner unknown' : `started from ${owner}`})`;
  });
  const caution = owners.includes(undefined)
    ? ' One with no known owner may be a running test.'
    : '';
  return `${listed.join(', ')}. Wait until its owner removes it.${caution} See "Wait for a busy rig" in packages/test-rig/README.md.`;
}
