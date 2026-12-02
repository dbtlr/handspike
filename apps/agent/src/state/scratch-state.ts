import { join } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';

import { prepareStateFolder } from './folder.js';
import type { AgentStatePaths } from './folder.js';

/**
 * For tests only: a state folder prepared for the account `uid` in a new scratch folder, which
 * the test framework removes when the test ends. Call it inside a test or a `beforeEach`.
 */
export function makeScratchState(uid: number, platform: NodeJS.Platform): AgentStatePaths {
  const scratch = makeScratchDirectory('agent-state');
  return prepareStateFolder(join(scratch, 'state'), uid, platform, () => {});
}
