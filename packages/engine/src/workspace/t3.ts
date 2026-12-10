import type { CaptureContext } from '../capture/types.js';
import { resolvePath } from '../executor/executor.js';
import type { Executor, RunResult } from '../executor/executor.js';

type Run = CaptureContext['run'];

/** Where the T3 Code app installs its CLI, home-relative. */
export const t3Path = '~/.t3/bin/t3';

/** T3 Code's CLI as a home-relative path, or null when the machine has none. */
export async function t3Program(executor: Pick<Executor, 'home' | 'stat'>): Promise<string | null> {
  return (await executor.stat(resolvePath(executor, t3Path), { follow: true })) === null
    ? null
    : t3Path;
}

/** What t3 said about a folder: a project or not, that it cannot start, or an answer it does not know. */
export type T3ProjectAnswer =
  | { kind: 'project'; project: boolean }
  | { kind: 'cannot-start' }
  | { kind: 'unknown'; result: RunResult };

/**
 * Asks t3 whether the folder is a T3 Code project, for the capture and the `t3.project` formula
 * alike. t3 has no project list, so this asks for the project's threads, which fails with
 * "No T3 Code project matches" for a folder that is not one. Any other failure, such as a server
 * that is not running, is an answer it does not know.
 */
export async function askT3Project(
  run: Run,
  program: string,
  dir: string,
): Promise<T3ProjectAnswer> {
  const result = await run(program, ['thread', 'list', '--project', dir, '--json']);
  if (result === undefined) {
    return { kind: 'cannot-start' };
  }
  if (result.code === 0) {
    return { kind: 'project', project: true };
  }
  return /No T3 Code project matches/.test(`${result.stderr}\n${result.stdout}`)
    ? { kind: 'project', project: false }
    : { kind: 'unknown', result };
}

/** Whether the folder is a T3 Code project; null when t3 cannot say, such as when its server is not running. */
export async function isT3Project(run: Run, program: string, dir: string): Promise<boolean | null> {
  const answer = await askT3Project(run, program, dir);
  return answer.kind === 'project' ? answer.project : null;
}

/** The arguments that add a folder as a T3 Code project. */
export const t3AddArgs = (dir: string, title: string): string[] => [
  'project',
  'add',
  dir,
  '--title',
  title,
];
