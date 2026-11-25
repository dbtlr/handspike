import { join } from 'node:path';

import { entries, readJson, tilde } from '../capture/files.js';
import type { Provider } from '../capture/types.js';

/** Where the skills CLI (vercel-labs/skills) keeps global skills and its record of them. */
export const sharedSkillsDir = (home: string): string => join(home, '.agents', 'skills');
export const skillLockPath = (home: string): string => join(home, '.agents', '.skill-lock.json');

type LockEntry = {
  source?: string;
  sourceType?: string;
  sourceUrl?: string;
  skillPath?: string;
  skillFolderHash?: string;
};

export const skills: Provider = {
  id: 'skills',
  description: 'Global skills installed with the skills CLI, from its lock file.',
  appliesTo: () => true,
  async capture(ctx) {
    const lock = (await readJson(skillLockPath(ctx.home))) as
      | { skills?: Record<string, LockEntry> }
      | undefined;
    const folders = await entries(sharedSkillsDir(ctx.home));
    if (lock === undefined && folders.length === 0) {
      return { status: 'absent', summary: 'no skills installed with the skills CLI' };
    }
    // installedAt and updatedAt change on every reinstall, so state keeps only where each skill came from.
    const installed = Object.fromEntries(
      Object.entries(lock?.skills ?? {})
        .toSorted(([a], [b]) => a.localeCompare(b))
        .map(([name, e]) => [
          name,
          {
            source: e.source ?? null,
            sourceType: e.sourceType ?? null,
            skillPath: e.skillPath ?? null,
            hash: e.skillFolderHash ?? null,
          },
        ]),
    );
    // `skills check` exits 1 when a source has moved on (ADR-0010). Null when the CLI is missing or the check failed.
    let updates: boolean | null = null;
    if (Object.keys(installed).length > 0) {
      const check = await ctx.run('mise', ['exec', '--', 'skills', 'check', '-g'], {
        cwd: ctx.home,
        env: { DISABLE_TELEMETRY: '1', DO_NOT_TRACK: '1' },
      });
      if (
        check !== undefined &&
        (check.code === 0 || check.code === 1) &&
        /up to date|update/i.test(check.stdout + check.stderr)
      ) {
        updates = check.code === 1;
      }
    }
    return {
      status: 'captured',
      summary: `${Object.keys(installed).length} skills${updates === true ? ', updates available' : ''} (${Object.keys(installed).join(', ') || 'none'})`,
      data: { lock: tilde(ctx.home, skillLockPath(ctx.home)), installed, folders, updates },
    };
  },
};
