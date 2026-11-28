import { existsSync } from 'node:fs';
import { mkdir, readFile } from 'node:fs/promises';

import { parse } from 'smol-toml';

import { createLocalExecutor } from '../executor/local.js';
import { childPath } from '../executor/path.js';
import { ownConfigNames } from '../formulas/mise-dir.js';
import { miseStatus } from '../providers/workspaces.js';
import { declareWorkspace, declaredEntry } from './entry.js';
import { createRepo, repoExists } from './github.js';
import type { Run } from './github.js';
import type { NewWorkspace, Observed, Step, StepId } from './steps.js';
import { isT3Project, t3AddArgs } from './t3.js';
import { recordRendered, renderedTemplates } from './templates.js';
import type { Template } from './templates.js';

/** Lets mise read the new workspace's config before handspike trusts it, for Copier tasks and `mise use`. */
const trusting = (dir: string) => ({ cwd: dir, env: { MISE_TRUSTED_CONFIG_PATHS: dir } });

const hasMiseConfig = (dir: string): boolean =>
  ownConfigNames.some((f) => existsSync(childPath(dir, f)));

/** The tools the workspace's mise.toml lists. */
async function miseTools(dir: string): Promise<string[]> {
  const file = childPath(dir, 'mise.toml');
  if (!existsSync(file)) {
    return [];
  }
  const tools =
    (parse(await readFile(file, 'utf8')) as { tools?: Record<string, unknown> }).tools ?? {};
  return Object.keys(tools);
}

async function miseReady(run: Run, home: string, dir: string): Promise<boolean | null> {
  const status = await miseStatus(createLocalExecutor(home, run), dir);
  return status === null ? null : status.trusted === true && status.missing.length === 0;
}

/** What is already in place for the workspace, from the folder, its git repo, the base layer, and GitHub. */
export async function observe(
  run: Run,
  home: string,
  repo: string,
  ws: NewWorkspace,
): Promise<Observed> {
  const git = existsSync(childPath(ws.dir, '.git'));
  const ok = async (args: string[]) =>
    git && (await run('git', ['-C', ws.dir, ...args]))?.code === 0;
  const origin = git
    ? await run('git', ['-C', ws.dir, 'config', '--get', 'remote.origin.url'])
    : undefined;
  return {
    dir: existsSync(ws.dir),
    git,
    commit: await ok(['rev-parse', '--verify', '--quiet', 'HEAD']),
    origin: origin?.code === 0 ? origin.stdout.trim() || null : null,
    upstream: await ok(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}']),
    entry: await declaredEntry(repo, ws.name),
    githubRepo:
      ws.github === null ? false : await repoExists(run, `${ws.github.owner}/${ws.github.repo}`),
    t3Project:
      ws.t3 !== null && existsSync(ws.dir) && (await isT3Project(run, ws.t3, ws.dir)) === true,
    rendered: await renderedTemplates(ws.dir),
    tools: await miseTools(ws.dir),
    miseReady: await miseReady(run, home, ws.dir),
  };
}

export type StepResult = {
  step: StepId;
  status: 'done' | 'failed';
  detail: string;
};

async function command(
  run: Run,
  program: string,
  args: string[],
  options: string | { cwd: string; env: Record<string, string> },
): Promise<string | null> {
  const result = await run(program, args, typeof options === 'string' ? { cwd: options } : options);
  if (result === undefined) {
    return `${program} is not installed`;
  }
  if (result.code === 0) {
    return null;
  }
  return (
    `${result.stderr}\n${result.stdout}`.trim().split('\n').slice(-3).join(' / ') ||
    `exit ${result.code}`
  );
}

/** `copier copy` with every value as data, overwriting what an earlier template wrote. handspike's own templates are trusted to run tasks. */
export function copierArgs(
  template: Template,
  data: Record<string, string>,
  dir: string,
): string[] {
  const values = Object.entries(data).flatMap(([k, v]) => ['--data', `${k}=${v}`]);
  return [
    'exec',
    '--',
    'copier',
    'copy',
    '--defaults',
    '--overwrite',
    '--trust',
    ...values,
    template.source,
    dir,
  ];
}

async function perform(
  run: Run,
  repo: string,
  ws: NewWorkspace,
  step: Step,
): Promise<string | null> {
  const github = ws.github;
  switch (step.id) {
    case 'create-folder': {
      await mkdir(ws.dir, { recursive: true });
      return null;
    }
    case 'render-template': {
      if (step.template === undefined) {
        return null;
      }
      const failure = await command(
        run,
        'mise',
        copierArgs(step.template, ws.data, ws.dir),
        trusting(ws.dir),
      );
      if (failure === null) {
        await recordRendered(ws.dir, step.template.name);
      }
      return failure;
    }
    case 'add-tools': {
      return command(run, 'mise', ['use', ...ws.tools], trusting(ws.dir));
    }
    case 'mise-setup': {
      if (!hasMiseConfig(ws.dir)) {
        return null;
      }
      return (
        (await command(run, 'mise', ['trust', '--yes'], ws.dir)) ??
        command(run, 'mise', ['install'], ws.dir)
      );
    }
    case 'git-init': {
      return command(run, 'git', ['init'], ws.dir);
    }
    case 'first-commit': {
      return (
        (await command(run, 'git', ['add', '-A'], ws.dir)) ??
        command(run, 'git', ['commit', '--allow-empty', '-m', `Start ${ws.name}`], ws.dir)
      );
    }
    case 'declare': {
      await declareWorkspace(repo, ws.name, null);
      return null;
    }
    case 'create-repo': {
      if (github === null) {
        return null;
      }
      const result = await createRepo(run, github);
      return result.code === 0
        ? null
        : result.stderr.trim() || result.stdout.trim() || `exit ${result.code}`;
    }
    case 'set-origin': {
      return github === null
        ? null
        : command(run, 'git', ['remote', 'add', 'origin', github.url], ws.dir);
    }
    case 'push': {
      return command(run, 'git', ['push', '-u', 'origin', 'HEAD'], ws.dir);
    }
    case 'record-remote': {
      if (github !== null) {
        await declareWorkspace(repo, ws.name, github.url);
      }
      return null;
    }
    case 't3-project': {
      return ws.t3 === null ? null : command(run, ws.t3, t3AddArgs(ws.dir, ws.name), ws.dir);
    }
  }
}

/** Runs the steps not yet done, in order, stopping at the first that fails so a rerun continues from it. */
export async function runSteps(
  run: Run,
  repo: string,
  ws: NewWorkspace,
  steps: Step[],
  starting: (step: Step) => Promise<void>,
): Promise<StepResult[]> {
  const results: StepResult[] = [];
  for (const step of steps.filter((s) => !s.done)) {
    await starting(step);
    const failure = await perform(run, repo, ws, step);
    results.push({
      step: step.id,
      status: failure === null ? 'done' : 'failed',
      detail: failure ?? step.description,
    });
    if (failure !== null) {
      break;
    }
  }
  return results;
}
