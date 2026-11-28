import { join } from 'node:path';

import { entries, readJson, tilde } from '../capture/files.js';
import type { Provider } from '../capture/types.js';
import { readCheck, skillsCommand } from '../formulas/skills.js';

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
    // The skills `skills check -g` says have an update (ADR-0020), read as `skills.latest` reads
    // them. Null when the CLI is missing or its output cannot be read per skill.
    let outdated: string[] | null = null;
    if (Object.keys(installed).length > 0) {
      const { program, args, env } = skillsCommand(['check', '-g']);
      const check = await ctx.run(program, args, { cwd: ctx.home, env });
      const read = check === undefined ? undefined : readCheck(check);
      outdated = read?.ok === true ? read.data : null;
    }
    return {
      status: 'captured',
      summary: `${Object.keys(installed).length} skills${outdated !== null && outdated.length > 0 ? `, updates for ${outdated.join(', ')}` : ''} (${Object.keys(installed).join(', ') || 'none'})`,
      data: {
        lock: tilde(ctx.home, skillLockPath(ctx.home)),
        installed,
        folders,
        outdated,
      },
    };
  },
};
