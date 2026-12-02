import { rmSync } from 'node:fs';
import { join } from 'node:path';

import { makeScratchDirectory } from '@handspike/service/scratch-directory.js';

import { prepareStateFolder } from './folder.js';
import type { AgentStatePaths } from './folder.js';

/**
 * For tests only: a state folder prepared for the account `uid` in a new scratch folder, and what
 * removes the scratch folder when the test ends.
 */
export function makeScratchState(
  uid: number,
  platform: NodeJS.Platform,
): { readonly paths: AgentStatePaths; readonly remove: () => void } {
  const scratch = makeScratchDirectory();
  const paths = prepareStateFolder(join(scratch, 'state'), uid, platform, () => {});
  return {
    paths,
    remove: () => {
      rmSync(scratch, { recursive: true });
    },
  };
}
