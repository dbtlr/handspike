import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';

import { sha256 } from '../capture/files.js';
import { childPath } from '../executor/path.js';
import { operation } from '../formula/formula.js';
import { handspikeBinary } from '../formulas/handspike.js';
import { handspikeBinaryMode, handspikeBinaryPath } from '../providers/handspike.js';
import { observed } from './types.js';
import type { Planner } from './types.js';

/** `bun run build` in cli/ compiles handspike for the controller's platform into this path. */
export const handspikeBuildPath = (repo: string): string => childPath(repo, 'cli/dist/handspike');

/** Installs the repo's build of handspike as the host's `handspike` command, so it and its completions are on PATH. */
export const handspikePlanner: Planner = {
  provider: 'handspike',
  formulas: [handspikeBinary.name],
  async plan(composed, observations) {
    const source = handspikeBuildPath(composed.repo);
    const current = observed<{ exists: boolean; sha256?: string; mode?: number }>(
      observations,
      'handspike',
    );
    if (!existsSync(source)) {
      return [
        {
          provider: 'handspike',
          action: 'missing',
          item: handspikeBinaryPath,
          detail: 'no build in cli/dist/handspike; run bun run build in cli/',
        },
      ];
    }
    const hash = sha256(await readFile(source));
    if (
      current?.exists === true &&
      current.sha256 === hash &&
      current.mode === handspikeBinaryMode
    ) {
      return [];
    }
    return [
      {
        provider: 'handspike',
        action: current?.exists === true ? 'update' : 'install',
        item: handspikeBinaryPath,
        detail: 'the compiled build in cli/dist/handspike',
        op: operation(handspikeBinary, {
          path: handspikeBinaryPath,
          source,
          sha256: hash,
          mode: handspikeBinaryMode,
        }),
      },
    ];
  },
};
