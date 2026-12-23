import { chmodSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

import type { Executor, RunResult } from '../../executor/executor.js';
import { scriptedExecutor } from '../../executor/scripted.js';
import type { ScriptedProgram } from '../../executor/scripted.js';
import type { Operation, OperationResult } from '../../formula/formula.js';
import { runOperations } from '../../formula/run.js';
import { adoptionFormulas } from './index.js';

// For tests of the adoption formulas: an executor whose file methods act under a scratch folder
// standing in for the machine's root, with scripted programs, and a run of operations through it.

/** A program's answer: exit 0 with what it printed. */
export const ok = (stdout = ''): RunResult => ({ code: 0, stdout, stderr: '' });

/** A program's answer: a non-zero exit with what it printed on standard error. */
export const fails = (code: number, stderr = ''): RunResult => ({ code, stdout: '', stderr });

/**
 * A scripted executor, as `scriptedExecutor` makes one, whose file methods take every absolute path
 * as one under `root`, so a formula that names `/etc/sudoers.d` acts on `<root>/etc/sudoers.d`. A
 * path already under `root`, such as the home, is left as it is. Programs get their arguments as
 * the formula wrote them; `onDisk` gives the path a program should act on. `calls` records every
 * run as `[program, ...args]`.
 */
export function rootedExecutor(
  root: string,
  programs: Record<string, ScriptedProgram> = {},
  home = join(root, 'home'),
): Executor & { calls: string[][]; onDisk(path: string): string } {
  mkdirSync(home, { recursive: true });
  const inner = scriptedExecutor(home, programs);
  const onDisk = (path: string): string =>
    path === root || path.startsWith(`${root}/`) ? path : join(root, path);
  return {
    ...inner,
    calls: inner.calls,
    onDisk,
    readFile: (path) => inner.readFile(onDisk(path)),
    stat: (path, options) => inner.stat(onDisk(path), options),
    list: (path) => inner.list(onDisk(path)),
    physicalPath: (path, options) => inner.physicalPath(onDisk(path), options),
    writeFile: (path, content, mode) => inner.writeFile(onDisk(path), content, mode),
    guardedChange: (path, expected, next, backup) =>
      inner.guardedChange(
        onDisk(path),
        expected,
        next,
        backup === undefined ? undefined : onDisk(backup),
      ),
    copy: (from, to) => inner.copy(onDisk(from), onDisk(to)),
    move: (from, to) => inner.move(onDisk(from), onDisk(to)),
    remove: (path) => inner.remove(onDisk(path)),
  };
}

/** Scripted `mkdir` and `chmod` that act on the disk as `onDisk` places a path. */
export function fileTools(onDisk: (path: string) => string): Record<string, ScriptedProgram> {
  return {
    mkdir: (args) => {
      const path = args.at(-1) ?? '';
      const mode = args[0] === '-m' ? Number.parseInt(args[1] ?? '', 8) : 0o755;
      mkdirSync(onDisk(path), { mode });
      return ok();
    },
    chmod: (args) => {
      chmodSync(onDisk(args[1] ?? ''), Number.parseInt(args[0] ?? '', 8));
      return ok();
    },
  };
}

/** Runs the operations through `executor` with the adoption formulas, backing up under `backupDir`. */
export function runWith(
  executor: Executor,
  ops: Operation[],
  backupDir: string,
): Promise<OperationResult[]> {
  return runOperations(
    {
      executor,
      formulas: adoptionFormulas,
      backupDir,
      secrets: [],
      starting: async () => {},
    },
    ops,
  );
}
