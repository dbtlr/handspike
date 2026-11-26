import { randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';

import { sha256 } from '../capture/files.js';
import type { RunResult } from '../capture/types.js';
import { readText, resolvePath } from '../executor/executor.js';
import type { Executor } from '../executor/executor.js';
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
  return join(
    home,
    '.local',
    'state',
    'handspike',
    'backups',
    now.toISOString().replace(/[:.]/g, '-'),
  );
}

const expand = (ctx: ApplyContext, path: string): string => resolvePath(ctx.executor, path);

/**
 * The permission bits a replaced file keeps. A link is followed to the file it points at, so the
 * file written in its place is as private as that one; a link that cannot be followed gives 0o600.
 */
async function modeOf(ctx: ApplyContext, path: string): Promise<number> {
  const info = await ctx.executor.stat(path, { follow: true });
  return info === null ? 0o600 : info.mode & 0o777;
}

/** The last lines of a failed command's output, enough to see why without the whole log. */
function tail(result: RunResult): string {
  const lines = `${result.stderr}\n${result.stdout}`.trim().split('\n').filter(Boolean);
  // Tools such as brew print their error, then the rollback; the error line is the one worth showing.
  const errors = lines.filter((l) => /^(error|fatal)\b|^Error:/i.test(l.trim()));
  return (errors.length > 0 ? errors : lines.slice(-3)).join(' / ') || `exit ${result.code}`;
}

async function command(
  ctx: ApplyContext,
  program: string,
  args: string[],
  cwd?: string,
  env?: Record<string, string>,
): Promise<OperationResult['status'] | string> {
  const result = await ctx.executor.run(program, args, { cwd, env });
  if (result === undefined) {
    return `${program} is not installed`;
  }
  return result.code === 0 ? 'done' : tail(result);
}

async function writeOwnedFile(
  ctx: ApplyContext,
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
        detail: `${op.check} -n rejected it: ${tail(checked)}`,
      };
    }
  }
  const backup = current === null ? '' : `; backup in ${await backUp(ctx, path)}`;
  const mode = op.mode ?? (current === null ? 0o644 : await modeOf(ctx, path));
  await ctx.executor.writeFile(path, op.content, mode);
  return { operation, status: 'done', detail: `wrote ${op.content.length} bytes${backup}` };
}

/** The paths each apply has backed up so far, so a later backup keeps what an earlier one saved. */
const backedUp = new WeakMap<ApplyContext, Set<string>>();

/**
 * Copies a file or folder to the backup folder, keeping its home-relative path, and returns where,
 * home-relative. A path that is, or lies in, one backed up already in this apply is not copied
 * again, and a folder holding paths backed up already gets everything else under it, leaving those
 * earlier backups as they are, so each backed-up path holds what was there before the apply. A
 * file the apply created inside a folder that a later operation backs up is copied with it. A path whose
 * backup already holds a different kind of thing, such as a folder where a link now is, rejects.
 */
async function backUp(ctx: ApplyContext, path: string): Promise<string> {
  const home = ctx.executor.home;
  const relativePath = path.startsWith(`${home}/`)
    ? path.slice(home.length + 1)
    : path.replace(/^\//, '');
  const target = join(ctx.backupDir, relativePath);
  const saved = backedUp.get(ctx) ?? new Set<string>();
  backedUp.set(ctx, saved);
  await copyMissing(ctx.executor, path, target, saved);
  saved.add(target);
  return target.replace(`${home}/`, '~/');
}

/**
 * Copies what is at `from` to `to`, keeping every file and folder already under `to`, and copying
 * nothing into a path in `saved` or under one.
 */
async function copyMissing(
  executor: Executor,
  from: string,
  to: string,
  saved: ReadonlySet<string>,
): Promise<void> {
  for (let at = to; at !== dirname(at); at = dirname(at)) {
    if (saved.has(at)) {
      return;
    }
  }
  const existing = await executor.stat(to);
  if (existing === null) {
    await executor.copy(from, to);
    return;
  }
  if ((await executor.stat(from))?.type !== existing.type) {
    const shown = from.replace(`${executor.home}/`, '~/');
    throw new Error(`${shown}: the backup already holds a different kind of thing there`);
  }
  if (existing.type !== 'directory') {
    return;
  }
  for (const name of (await executor.list(from)) ?? []) {
    await copyMissing(executor, join(from, name), join(to, name), saved);
  }
}

const telemetryOff = { DISABLE_TELEMETRY: '1', DO_NOT_TRACK: '1' };

async function runOne(ctx: ApplyContext, op: Operation): Promise<OperationResult> {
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
      const backup = before === null ? '' : `; backup in ${await backUp(ctx, path)}`;
      await ctx.executor.writeFile(path, after, before === null ? 0o644 : await modeOf(ctx, path));
      return { operation, status: 'done', detail: `kept every other key${backup}` };
    }
    case 'git-config': {
      // git writes ~/.gitconfig itself; handspike backs it up once, then sets each declared key.
      const path = join(ctx.executor.home, '.gitconfig');
      const backup =
        (await ctx.executor.stat(path)) !== null ? `; backup in ${await backUp(ctx, path)}` : '';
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
      const dir = expand(ctx, op.dir);
      const backup =
        (await ctx.executor.stat(dir)) !== null ? `; backup in ${await backUp(ctx, dir)}` : '';
      const staging = `${dir}.handspike-${randomBytes(4).toString('hex')}`;
      for (const [file, content] of Object.entries(op.files)) {
        await ctx.executor.writeFile(join(staging, file), Buffer.from(content, 'base64'), 0o644);
      }
      await ctx.executor.writeFile(
        join(staging, SKILL_MARKER),
        Buffer.from(
          'Installed by handspike from agents/skills. handspike removes this folder once no skill there applies.\n',
        ),
        0o644,
      );
      await ctx.executor.move(staging, dir);
      return {
        operation,
        status: 'done',
        detail: `${Object.keys(op.files).length} files${backup}`,
      };
    }
    case 'remove-skill': {
      const dir = expand(ctx, op.dir);
      if ((await ctx.executor.stat(dir)) === null) {
        return { operation, status: 'skipped', detail: 'already gone' };
      }
      const backup = await backUp(ctx, dir);
      await ctx.executor.remove(dir);
      return { operation, status: 'done', detail: `backup in ${backup}` };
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
        ['mise.toml', '.mise.toml', '.tool-versions'].map((f) => ctx.executor.stat(join(dir, f))),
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
        await command(ctx, expand(ctx, op.program), t3AddArgs(expand(ctx, op.dir), op.title)),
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

/** Runs operations in order. A failed operation is reported and the rest still run; none is retried. */
export async function applyOperations(
  ctx: ApplyContext,
  ops: readonly Operation[],
): Promise<OperationResult[]> {
  const results: OperationResult[] = [];
  for (const op of ops) {
    await ctx.starting(op);
    try {
      results.push(await runOne(ctx, op));
    } catch (error) {
      results.push({
        operation: describe(op),
        status: 'failed',
        detail: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return results;
}
