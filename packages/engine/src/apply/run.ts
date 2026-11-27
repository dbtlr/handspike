import { randomBytes } from 'node:crypto';

import { sha256 } from '../capture/files.js';
import { createBackup } from '../executor/backup.js';
import type { Backup } from '../executor/backup.js';
import { readText, resolvePath } from '../executor/executor.js';
import type { Executor } from '../executor/executor.js';
import { errorLines } from '../executor/output.js';
import { changeablePath, childPath } from '../executor/path.js';
import { SKILL_MARKER } from '../harness/adapter.js';
import { t3AddArgs } from '../workspace/t3.js';
import { describe } from './ops.js';
import type { Operation, OperationResult } from './ops.js';
import { expandHome, mergedSettings } from './settings.js';

export type ApplyContext = {
  /** Every file change and program an apply makes goes through this. */
  executor: Executor;
  /** Where files this apply replaces are copied first: `~/.local/state/handspike/backups/<stamp>`. */
  backupDir: string;
  /** Called before each operation starts, so the operator sees long installs progress. */
  starting(op: Operation): Promise<void>;
};

export function backupDirFor(home: string, now: Date): string {
  return childPath(
    home,
    `.local/state/handspike/backups/${now.toISOString().replace(/[:.]/g, '-')}`,
  );
}

/** What one old operation runs with: the executor, and the backup of the apply or run it is in. */
export type OperationContext = { executor: Executor; backup: Pick<Backup, 'backup'> };

const expand = (ctx: OperationContext, path: string): string => resolvePath(ctx.executor, path);

/** Backs up `path` and says where, as the end of a detail, or nothing when nothing was there. */
async function backedUp(ctx: OperationContext, path: string): Promise<string> {
  const saved = await ctx.backup.backup(path);
  return saved === null ? '' : `; backup in ${saved}`;
}

/**
 * The permission bits a replaced file keeps. A link is followed to the file it points at, so the
 * file written in its place is as private as that one; a link that cannot be followed gives 0o600.
 */
async function modeOf(ctx: OperationContext, path: string): Promise<number> {
  const info = await ctx.executor.stat(path, { follow: true });
  return info === null ? 0o600 : info.mode & 0o777;
}

async function command(
  ctx: OperationContext,
  program: string,
  args: string[],
  cwd?: string,
  env?: Record<string, string>,
): Promise<OperationResult['status'] | string> {
  const result = await ctx.executor.run(program, args, { cwd, env });
  if (result === undefined) {
    return `${program} is not installed`;
  }
  return result.code === 0 ? 'done' : errorLines(result);
}

async function writeOwnedFile(
  ctx: OperationContext,
  op: Extract<Operation, { kind: 'write-file' }>,
): Promise<OperationResult> {
  const operation = describe(op);
  const path = expand(ctx, op.path);
  const current = await readText(ctx.executor, path);
  const currentSha = current === null ? null : sha256(current);
  if (currentSha !== op.expectSha256) {
    return {
      operation,
      status: 'skipped',
      detail: 'changed since the plan; run handspike plan again',
    };
  }
  if (op.check !== undefined) {
    const checked = await ctx.executor.run(op.check, ['-n'], { input: op.content });
    if (checked === undefined) {
      return {
        operation,
        status: 'failed',
        detail: `${op.check} is not installed to check the file`,
      };
    }
    if (checked.code !== 0) {
      return {
        operation,
        status: 'failed',
        detail: `${op.check} -n rejected it: ${errorLines(checked)}`,
      };
    }
  }
  // Backed up as it is now, not as the read found it: the check program may have created it since.
  const backup = await backedUp(ctx, path);
  const mode = op.mode ?? (current === null ? 0o644 : await modeOf(ctx, path));
  await ctx.executor.writeFile(path, op.content, mode);
  return { operation, status: 'done', detail: `wrote ${op.content.length} bytes${backup}` };
}

const skillMarkerText =
  'Installed by handspike from agents/skills. handspike removes this folder once no skill there applies.\n';

/**
 * Writes the skill's files into a staging folder beside its folder, then moves the staging folder
 * into place. Every file's path is checked before anything is backed up or written, so a name that
 * is empty, holds a `.` or `..` part, or starts or ends with a slash fails the operation with
 * nothing changed, and a write or move that fails removes the staging folder.
 */
async function installSkill(
  ctx: OperationContext,
  op: Extract<Operation, { kind: 'install-skill' }>,
): Promise<OperationResult> {
  // The root rejects here, so the suffix below never names an entry at the top of the filesystem.
  const dir = changeablePath(expand(ctx, op.dir));
  const staging = `${dir}.handspike-${randomBytes(4).toString('hex')}`;
  const files: [string, Uint8Array][] = [
    ...Object.entries(op.files).map(([name, content]): [string, Uint8Array] => [
      childPath(staging, name),
      Buffer.from(content, 'base64'),
    ]),
    [childPath(staging, SKILL_MARKER), Buffer.from(skillMarkerText)],
  ];
  const backup = await backedUp(ctx, dir);
  try {
    for (const [path, content] of files) {
      await ctx.executor.writeFile(path, content, 0o644);
    }
    await ctx.executor.move(staging, dir);
  } catch (error) {
    // The failure is reported as its own error; a cleanup that fails too is named after it.
    const message = error instanceof Error ? error.message : String(error);
    await ctx.executor.remove(staging).catch((cleanup: unknown) => {
      throw new Error(
        `${message}; the staging folder ${staging} could not be removed: ${cleanup instanceof Error ? cleanup.message : String(cleanup)}`,
        { cause: error },
      );
    });
    throw error;
  }
  return {
    operation: describe(op),
    status: 'done',
    detail: `${Object.keys(op.files).length} files${backup}`,
  };
}

/**
 * The program to run: one that holds a `/` or starts with `~` is a path, made absolute with
 * `resolvePath`; a bare name reaches `run` as given, to be found on the `PATH`.
 */
const programPath = (ctx: OperationContext, program: string): string =>
  program.includes('/') || program.startsWith('~') ? expand(ctx, program) : program;

const telemetryOff = { DISABLE_TELEMETRY: '1', DO_NOT_TRACK: '1' };

async function runOne(ctx: OperationContext, op: Operation): Promise<OperationResult> {
  const operation = describe(op);
  const outcome = (status: OperationResult['status'] | string, done = ''): OperationResult =>
    status === 'done'
      ? { operation, status: 'done', detail: done }
      : { operation, status: 'failed', detail: status };
  switch (op.kind) {
    case 'write-file': {
      return writeOwnedFile(ctx, op);
    }
    case 'install-file': {
      // The source is the planning machine's build path, which the executor reads only because
      // the executor is local; HSPK-54 changes this.
      const content = await ctx.executor.readFile(op.source);
      if (content === null) {
        throw new Error(`ENOENT: ${op.source} does not exist`);
      }
      if (sha256(content) !== op.sha256) {
        return {
          operation,
          status: 'skipped',
          detail: 'the build changed since the plan; run handspike plan again',
        };
      }
      await ctx.executor.writeFile(expand(ctx, op.path), content, op.mode);
      return { operation, status: 'done', detail: `installed ${content.length} bytes` };
    }
    case 'mise-install': {
      return outcome(await command(ctx, 'mise', ['install', ...op.tools], ctx.executor.home));
    }
    case 'mise-upgrade': {
      return outcome(await command(ctx, 'mise', ['upgrade', ...op.tools], ctx.executor.home));
    }
    case 'brew-tap': {
      return outcome(
        await command(ctx, 'brew', ['tap', op.tap, ...(op.url === undefined ? [] : [op.url])]),
      );
    }
    case 'brew-install': {
      return outcome(await command(ctx, 'brew', ['install', ...op.formulae]));
    }
    case 'brew-upgrade': {
      return outcome(await command(ctx, 'brew', ['upgrade', ...op.formulae]));
    }
    case 'skills-add': {
      // The skills CLI sends usage telemetry unless told not to; handspike turns it off.
      return outcome(
        await command(
          ctx,
          'mise',
          [
            'exec',
            '--',
            'skills',
            'add',
            op.source,
            '--skill',
            op.skill,
            '-g',
            ...op.agents.flatMap((a) => ['-a', a]),
            '-y',
          ],
          ctx.executor.home,
          telemetryOff,
        ),
      );
    }
    case 'skills-remove': {
      // Named as a mise tool, so it runs even once no layer declares a CLI skill and mise no longer lists it.
      return outcome(
        await command(
          ctx,
          'mise',
          ['exec', 'npm:skills', '--', 'skills', 'remove', op.skill, '-g', '-y'],
          ctx.executor.home,
          telemetryOff,
        ),
      );
    }
    case 'skills-update': {
      return outcome(
        await command(
          ctx,
          'mise',
          ['exec', '--', 'skills', 'update', '-g', '-y'],
          ctx.executor.home,
          telemetryOff,
        ),
      );
    }
    case 'install-script': {
      return outcome(await command(ctx, '/bin/bash', ['-c', op.command], ctx.executor.home));
    }
    case 'harness-cli': {
      const [launcher, ...rest] = [...op.launcher, op.program];
      // No shell runs these, so a `~/` path is made absolute here, as in settings.
      const args = op.args.map((a) => expandHome(a, ctx.executor.home) as string);
      return outcome(
        await command(ctx, launcher ?? op.program, [...rest, ...args], ctx.executor.home),
      );
    }
    case 'merge-settings': {
      const path = expand(ctx, op.path);
      const { before, after } = mergedSettings(
        await readText(ctx.executor, path),
        op.format,
        op.set,
        ctx.executor.home,
      );
      if (before === after) {
        return { operation, status: 'done', detail: 'already set' };
      }
      // Backed up as it is now: a path with nothing there is recorded as absent.
      const backup = await backedUp(ctx, path);
      await ctx.executor.writeFile(path, after, before === null ? 0o644 : await modeOf(ctx, path));
      return { operation, status: 'done', detail: `kept every other key${backup}` };
    }
    case 'git-config': {
      // git writes ~/.gitconfig itself; handspike backs it up once, then sets each declared key.
      // One that is not there yet is recorded as absent, so the backup says git created it.
      const backup = await backedUp(ctx, childPath(ctx.executor.home, '.gitconfig'));
      for (const { key, value } of op.set) {
        const status = await command(
          ctx,
          'git',
          ['config', '--global', '--replace-all', key, value],
          ctx.executor.home,
        );
        if (status !== 'done') {
          return outcome(`${key}: ${status}`);
        }
      }
      return {
        operation,
        status: 'done',
        detail: `set ${op.set.length} keys, kept every other key${backup}`,
      };
    }
    case 'install-skill': {
      return installSkill(ctx, op);
    }
    case 'remove-skill': {
      const dir = expand(ctx, op.dir);
      if ((await ctx.executor.stat(dir)) === null) {
        return { operation, status: 'skipped', detail: 'already gone' };
      }
      const backup = await ctx.backup.backup(dir);
      await ctx.executor.remove(dir);
      return { operation, status: 'done', detail: backup === null ? '' : `backup in ${backup}` };
    }
    case 'git-clone': {
      const dir = expand(ctx, op.dir);
      if ((await ctx.executor.stat(dir)) !== null) {
        return { operation, status: 'skipped', detail: 'the folder already exists' };
      }
      const cloned = await command(ctx, 'git', [
        'clone',
        ...(op.branch === null ? [] : ['--branch', op.branch]),
        op.remote,
        dir,
      ]);
      if (cloned !== 'done') {
        return outcome(cloned);
      }
      const miseFiles = await Promise.all(
        ['mise.toml', '.mise.toml', '.tool-versions'].map((f) =>
          ctx.executor.stat(childPath(dir, f)),
        ),
      );
      const hasMise = miseFiles.some((info) => info !== null);
      if (!hasMise || !op.trust) {
        return { operation, status: 'done', detail: hasMise ? 'mise config left untrusted' : '' };
      }
      const trusted = await command(ctx, 'mise', ['trust', '--yes'], dir);
      if (trusted !== 'done') {
        return { operation, status: 'failed', detail: `cloned, but mise trust failed: ${trusted}` };
      }
      const installed = await command(ctx, 'mise', ['install'], dir);
      return installed === 'done'
        ? { operation, status: 'done', detail: 'cloned, trusted, and installed its mise tools' }
        : {
            operation,
            status: 'failed',
            detail: `cloned and trusted, but mise install failed: ${installed}`,
          };
    }
    case 'mise-trust': {
      return outcome(await command(ctx, 'mise', ['trust', '--yes'], expand(ctx, op.dir)));
    }
    case 'mise-install-dir': {
      return outcome(await command(ctx, 'mise', ['install'], expand(ctx, op.dir)));
    }
    case 't3-project-add': {
      return outcome(
        await command(ctx, programPath(ctx, op.program), t3AddArgs(expand(ctx, op.dir), op.title)),
      );
    }
    case 'brew-cask': {
      const status = await command(ctx, 'brew', [
        'install',
        '--cask',
        ...(op.adopt ? ['--adopt'] : []),
        op.cask,
      ]);
      if (status !== 'done' && op.adopt) {
        return {
          operation,
          status: 'failed',
          detail: `the installed app is not the one the cask installs, so brew would not adopt it; it was left as it is. ${status}`,
        };
      }
      return outcome(status);
    }
  }
}

/**
 * Runs one old operation with the backup of the apply or run it is in. A throw is reported as a
 * failure, with its message.
 */
export async function applyOperation(
  ctx: OperationContext,
  op: Operation,
): Promise<OperationResult> {
  try {
    return await runOne(ctx, op);
  } catch (error) {
    return {
      operation: describe(op),
      status: 'failed',
      detail: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * Runs operations in order, with one backup for the apply. A failed operation is reported and the
 * rest still run; none is retried.
 */
export async function applyOperations(
  ctx: ApplyContext,
  ops: readonly Operation[],
): Promise<OperationResult[]> {
  const run = { executor: ctx.executor, backup: createBackup(ctx.executor, ctx.backupDir) };
  const results: OperationResult[] = [];
  for (const op of ops) {
    await ctx.starting(op);
    results.push(await applyOperation(run, op));
  }
  return results;
}
