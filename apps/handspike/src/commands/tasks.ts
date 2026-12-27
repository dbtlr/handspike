import { resolve } from 'node:path';

import { nodeName } from '@handspike/api/connection.js';
import type { Findings, Runs, Withdrawn } from '@handspike/api/tasks.js';
import { cancelWork, readFindings, runTask } from '@handspike/service/operator.js';
import { Command } from '@loomcli/core';
import { json } from '@loomcli/plugins/format/views';
import { mcpCommand } from '@loomcli/plugins/mcp/extension';
import { z } from 'zod';

const state = { description: 'Private Hub directory.', required: true, type: 'string' } as const;
const recipe = {
  description: 'Recipe name in the Hub workspace.',
  required: true,
  type: 'string',
  validate: nodeName,
} as const;
const inputJson = z.string().refine((text) => {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}, 'Expected JSON');

export const runCommand = new Command('run', {
  description:
    'Run a recipe task on every matching Node and wait for the connected ones. A Node that is away is owed the run.',
  extensions: [
    mcpCommand({ annotations: { destructive: true, openWorld: true, readOnly: false } }),
  ],
})
  .option('state', state)
  .option('recipe', recipe)
  .option('task', { description: 'Task name in the recipe.', required: true, type: 'string' })
  .option('input', {
    default: '{}',
    description: 'Task input as JSON.',
    type: 'string',
    validate: inputJson,
  })
  .option('node', { description: 'Run on one Node only.', type: 'string', validate: nodeName })
  .option('preview', { description: 'Show what would run, without changes.', type: 'boolean' })
  .result<Runs>({ views: { json: json() } })
  .action(async ({ host, options, out, signal }) => {
    const input = z.json().parse(JSON.parse(options.input));
    await out.results(
      await runTask(
        resolve(host.cwd, options.state),
        options.recipe,
        { input, node: options.node, preview: options.preview, task: options.task },
        signal,
      ),
    );
  });

export const cancelCommand = new Command('cancel', {
  description: 'Withdraw what is still owed of one run or apply. An action already sent finishes.',
  extensions: [
    mcpCommand({ annotations: { destructive: true, openWorld: false, readOnly: false } }),
  ],
})
  .option('state', state)
  .option('recipe', recipe)
  .option('id', {
    description: 'Run ID or plan ID, as history --owed lists it.',
    required: true,
    type: 'string',
    validate: z.uuid(),
  })
  .option('node', { description: 'Cancel on one Node only.', type: 'string', validate: nodeName })
  .result<Withdrawn>({ views: { json: json() } })
  .action(async ({ host, options, out, signal }) => {
    await out.results(
      await cancelWork(
        resolve(host.cwd, options.state),
        options.recipe,
        { id: options.id, node: options.node },
        signal,
      ),
    );
  });

export const findingsCommand = new Command('findings', {
  description: 'Read stored findings, with the time each check last completed.',
  extensions: [
    mcpCommand({ annotations: { destructive: false, openWorld: false, readOnly: true } }),
  ],
})
  .option('state', state)
  .option('recipe', recipe)
  .result<Findings>({ views: { json: json() } })
  .action(async ({ host, options, out, signal }) => {
    await out.results(await readFindings(resolve(host.cwd, options.state), options.recipe, signal));
  });
