import { relative } from 'node:path';

import { captureContext } from '@handspike/engine/capture/run.js';
import { loadFleet, locateRepo } from '@handspike/engine/fleet/repo.js';
import { targetHost } from '@handspike/engine/fleet/target.js';
import { compose } from '@handspike/engine/layers/compose.js';
import { workspaceRoot } from '@handspike/engine/layers/root.js';
import { stableJson } from '@handspike/engine/state/store.js';
import { resolveAnswers } from '@handspike/engine/workspace/answers.js';
import { observe, runSteps } from '@handspike/engine/workspace/run.js';
import { planSteps } from '@handspike/engine/workspace/steps.js';
import { resolveTemplates } from '@handspike/engine/workspace/templates.js';
import type { ActionHandler } from '@loomcli/core';
import { confirm } from '@loomcli/prompts';

import type { newCommand, questionsCommand, templatesCommand } from '../commands/workspace.js';

type AnswerContext = Parameters<ActionHandler<typeof questionsCommand>>[0];

/** Resolves the answers given against this machine's layers. Workspaces are created on the machine running handspike. */
async function resolveHere({ args, host, options, signal }: AnswerContext) {
  const fleet = await loadFleet(locateRepo(options.repo, host.cwd));
  const { host: self } = await targetHost(fleet, undefined, host.home);
  const composed = await compose(fleet.repo, self);
  const { run } = captureContext(host, self, signal);
  const resolved = await resolveAnswers(
    {
      name: args.name,
      owner: options.owner,
      description: options.description,
      visibility: options.visibility,
      property: options.property,
      template: options.template,
      answer: options.answer,
      tool: options.tool,
    },
    { repo: fleet.repo, data: composed.data, root: workspaceRoot(composed), home: host.home, run },
  );
  return { repo: fleet.repo, run, resolved };
}

export const workspaceQuestions: ActionHandler<typeof questionsCommand> = async (context) => {
  const { owner, repo, dir, questions } = (await resolveHere(context)).resolved;
  await context.out.print(stableJson({ owner, repo, dir, questions }).trimEnd());
};

export const newWorkspace: ActionHandler<typeof newCommand> = async (context) => {
  const { out } = context;
  const { repo, run, resolved } = await resolveHere(context);
  const ws = resolved.workspace;
  if (ws === null) {
    return out.fatal(
      'Name the workspace: handspike workspace new <name>. handspike workspace questions lists every question it asks.',
    );
  }

  const steps = planSteps(ws, await observe(run, context.host.home, repo, ws));
  if (steps.every((s) => s.done)) {
    await out.info(`${resolved.dir} is already created.`);
    return out.results([]);
  }
  const lines = steps.map((s, i) => `${i + 1}. ${s.description}${s.done ? ' (done)' : ''}`);
  await out.info(
    `Creating ${resolved.dir}${resolved.repo === null ? ' with no GitHub repo' : ` as ${resolved.repo}`}. This runs, in order:\n${lines.join('\n')}`,
  );
  const go = await confirm(context, {
    message: `Create workspace ${ws.name}?`,
    default: false,
    option: 'yes',
  });
  if (!go) {
    await out.info('Nothing was changed.');
    return out.results([]);
  }

  const results = await runSteps(run, repo, ws, steps, (s) => out.info(`→ ${s.description}`));
  await out.results(results);
  const failed = results.find((r) => r.status === 'failed');
  if (failed !== undefined) {
    return out.fatal(
      `${failed.step} failed. Fix the cause and run the same command again; it continues from that step.`,
    );
  }
  const committedBefore = steps.find((s) => s.id === 'first-commit')?.done === true;
  const rendered = results.some((r) => r.step === 'render-template' || r.step === 'add-tools');
  const declared = results.some((r) => r.step === 'declare' || r.step === 'record-remote');
  await out.success(
    `Created ${resolved.dir}.${declared ? ' layers/base/workspaces.yaml now declares it; commit that change in the handspike repo.' : ''}`,
  );
  if (committedBefore && rendered) {
    await out.info(
      `The workspace already had commits, so the rendered files are left uncommitted in ${resolved.dir} for review.`,
    );
  }
};

export const listTemplates: ActionHandler<typeof templatesCommand> = async ({
  host,
  options,
  out,
}) => {
  const fleet = await loadFleet(locateRepo(options.repo, host.cwd));
  const { host: self } = await targetHost(fleet, undefined, host.home);
  const { common, stacks } = resolveTemplates((await compose(fleet.repo, self)).data, fleet.repo);
  const rows = [
    ...(common === null
      ? []
      : [
          {
            ...common,
            description: 'Rendered into every new workspace, before the stack template.',
          },
        ]),
    ...stacks,
  ];
  await out.results(
    rows.map((t) => ({
      name: t.name,
      description: t.description,
      source: relative(fleet.repo, t.source),
    })),
  );
};
