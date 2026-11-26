import type { OperationResult } from '@handspike/engine/formula/formula.js';
import { visibilities } from '@handspike/engine/plan/schemas.js';
import type { StepResult } from '@handspike/engine/workspace/run.js';
import { Command } from '@loomcli/core';
import { table } from '@loomcli/plugins/table';
import { oneOf } from '@loomcli/validators';

import { addWorkspace } from '../actions/workspace-add.js';
import { listTemplates, newWorkspace, workspaceQuestions } from '../actions/workspace-new.js';

/** The answers both `new` and `questions` take, so `questions` describes exactly what `new` would do. */
const answers = {
  name: { description: 'The workspace and app name. The repo name follows the owner naming rule.' },
  owner: {
    type: 'string',
    description: 'The GitHub owner from repositories.yaml, or none for no GitHub repo.',
  },
  description: { type: 'string', description: 'One line saying what the app is.' },
  visibility: {
    type: 'string',
    validate: oneOf(visibilities),
    description: 'Who can see the GitHub repo. Defaults to the owner one.',
  },
  property: {
    type: 'string',
    multiple: true,
    description: 'A repo custom property as key=value. Repeat for several.',
  },
  template: {
    type: 'string',
    description: 'The stack template from templates.yaml, rendered after common. Omit it for none.',
  },
  answer: {
    type: 'string',
    multiple: true,
    description: 'An answer to a template question as key=value. Repeat for several.',
  },
  tool: {
    type: 'string',
    multiple: true,
    description: 'A tool to add with mise use, as name or name@version. Repeat for several.',
  },
} as const;

export const questionsCommand = new Command('questions', {
  description:
    'Print, as JSON, every question workspace new asks for the answers given so far. Changes nothing.',
})
  .argument('name', answers.name)
  .option('owner', answers.owner)
  .option('description', answers.description)
  .option('visibility', answers.visibility)
  .option('property', answers.property)
  .option('template', answers.template)
  .option('answer', answers.answer)
  .option('tool', answers.tool)
  .action(workspaceQuestions);

export const newCommand = new Command('new', {
  description:
    'Create a workspace that starts blank: its folder, git repo, GitHub repo, and workspaces.yaml entry. Shows the plan and asks first.',
})
  .argument('name', answers.name)
  .option('owner', answers.owner)
  .option('description', answers.description)
  .option('visibility', answers.visibility)
  .option('property', answers.property)
  .option('template', answers.template)
  .option('answer', answers.answer)
  .option('tool', answers.tool)
  .option('yes', { type: 'boolean', short: 'y', description: 'Create without asking.' })
  .rows<StepResult>({
    views: {
      table: table({
        columns: [
          { key: 'status', header: 'RESULT' },
          { key: 'step', header: 'STEP' },
          { key: 'detail', header: 'DETAIL' },
        ],
      }),
    },
  })
  .action(newWorkspace);

export const addCommand = new Command('add', {
  description:
    'Add a workspace from an existing GitHub repo: declare it in base, clone it, set up mise, and add it to T3 Code. Shows the plan and asks first.',
})
  .argument('repo', { description: 'The GitHub repo: its URL, or owner/repo.', required: true })
  .option('name', {
    type: 'string',
    description:
      'The workspace name. Defaults to the repo name, with the owner naming rule undone.',
  })
  .option('branch', {
    type: 'string',
    description: 'The branch to check out when cloning. Defaults to the repo default branch.',
  })
  .option('trust', {
    type: 'boolean',
    description: 'Trust the repo mise config. Always on for owners in repositories.yaml.',
  })
  .option('yes', { type: 'boolean', short: 'y', description: 'Add without asking.' })
  .rows<OperationResult>({
    views: {
      table: table({
        columns: [
          { key: 'status', header: 'RESULT' },
          { key: 'operation', header: 'STEP' },
          { key: 'detail', header: 'DETAIL' },
        ],
      }),
    },
  })
  .action(addWorkspace);

export type TemplateRow = {
  name: string;
  description: string;
  source: string;
};

export const templatesCommand = new Command('templates', {
  description: 'List the Copier templates workspace new can render on this machine.',
})
  .rows<TemplateRow>({
    views: {
      table: table({
        columns: [
          { key: 'name', header: 'TEMPLATE' },
          { key: 'description', header: 'DESCRIPTION' },
          { key: 'source', header: 'SOURCE' },
        ],
      }),
    },
  })
  .action(listTemplates);

export const workspaceCommand = new Command('workspace', {
  description: 'Create workspaces, or add them from GitHub.',
})
  .command(newCommand)
  .command(addCommand)
  .command(questionsCommand)
  .command(templatesCommand);
