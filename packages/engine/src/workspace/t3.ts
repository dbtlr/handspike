import { existsSync } from 'node:fs';
import { join } from 'node:path';

import type { CaptureContext } from '../capture/types.js';

type Run = CaptureContext['run'];

/** Where the T3 Code app installs its CLI, home-relative. */
export const t3Path = '~/.t3/bin/t3';

/** T3 Code's CLI as a home-relative path, or null when this host has none. */
export function t3Program(home: string): string | null {
  return existsSync(join(home, '.t3', 'bin', 't3')) ? t3Path : null;
}

export const expandHome = (home: string, path: string): string =>
  path.startsWith('~/') ? join(home, path.slice(2)) : path;

/**
 * Whether the folder is a T3 Code project; null when t3 cannot say, such as when its server is
 * not running. t3 has no project list, so this asks for the project's threads, which fails with
 * "No T3 Code project matches" for a folder that is not one.
 */
export async function isT3Project(run: Run, program: string, dir: string): Promise<boolean | null> {
  const result = await run(program, ['thread', 'list', '--project', dir, '--json']);
  if (result === undefined) {
    return null;
  }
  if (result.code === 0) {
    return true;
  }
  return /No T3 Code project matches/.test(`${result.stderr}\n${result.stdout}`) ? false : null;
}

/** The arguments that add a folder as a T3 Code project. */
export const t3AddArgs = (dir: string, title: string): string[] => [
  'project',
  'add',
  dir,
  '--title',
  title,
];
