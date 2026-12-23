import { nodeIdentitySchema } from '@handspike/api/identity.js';
import { planDigestSchema } from '@handspike/api/requests.js';
import { failureChoiceSchema, procedureNameSchema } from '@handspike/engine/fleet/procedures.js';
import { Command, optionSet } from '@loomcli/core';
import { json } from '@loomcli/plugins/format/views';
import { z } from 'zod';

import {
  planForProcedure,
  rollBackProcedure,
  runProcedure,
  showProcedures,
} from '../actions/procedure.js';
import type {
  ProcedureRollbackResult,
  ProcedureRunResult,
  ProcedureStatusResult,
} from '../actions/procedure.js';
import { machineChoiceSchema } from '../database/attempts.js';
import type { ProcedurePlan } from '../procedures/plan.js';
import type { RollbackPlan } from '../procedures/rollback-plan.js';
import { databaseOption } from './database-option.js';
import { fleetOption } from './fleet-option.js';

const procedureArgument = {
  description: "The procedure's name, which is its file's under fleet/procedures.",
  required: true,
  validate: procedureNameSchema,
} as const;

// A value keeps every `=` after the first, and may be empty.
const inputValue = z.string().transform((given, context) => {
  const split = given.indexOf('=');
  if (split < 1) {
    context.addIssue({ code: 'custom', message: 'Give each input as name=value.' });
    return z.NEVER;
  }
  return { name: given.slice(0, split), value: given.slice(split + 1) };
});

const machineOf = z.string().transform((given, context) => {
  const [node, machine, ...rest] = given.split('=');
  const parsed = z
    .object({ machine: machineChoiceSchema, node: nodeIdentitySchema })
    .safeParse({ machine, node });
  if (!parsed.success || rest.length > 0) {
    context.addIssue({ code: 'custom', message: 'Give each machine as node=same or node=new.' });
    return z.NEVER;
  }
  return parsed.data;
});

/** What an operator says of the Nodes of an attempt, on a plan and on a start alike. */
const machineOption = optionSet({
  machine: {
    description:
      'For a Node paired again or revoked since the latest attempt worked on it: node-a=same when it is still the same machine, whose work a rollback takes back, or node-a=new when it is another machine or was set up afresh, whose work a rollback leaves alone. Give it once for each such Node, and the same to the plan and the start.',
    multiple: true,
    type: 'string',
    validate: machineOf,
  },
});

/** What an operator says of a run, on its plan and on its start alike. */
const requestOptions = optionSet({
  from: {
    description:
      'The stage to start from. The run leaves the stages before it alone, and the digest covers this stage, those after it, and the work that earlier runs left in place.',
    type: 'string',
    validate: procedureNameSchema,
  },
  'on-failure': {
    description:
      "What a failed step of this run does: rollback or stop. Without it, the procedure's file says so.",
    type: 'string',
    validate: failureChoiceSchema,
  },
  with: {
    description:
      'The value of one input, as name=value. Give it once for each input the procedure declares. Values are shown in the plan and the status, so keep secrets out of them.',
    multiple: true,
    type: 'string',
    validate: inputValue,
  },
});

export const procedurePlanCommand = new Command('plan', {
  description:
    'Show what a run of a procedure would do: every stage in order, the Nodes it selects, each step it would run there, and the digest that approves the run. Says what a failed step does, and lists what earlier runs left in place that a rollback would reach. Marks each action, each step that declares a down and each network change with the checks that follow it, and warns of what may stop the run. With --rollback, show instead what a rollback of its latest attempt would do: each down it would run, what it would leave in place, and the digest that approves it. Plan sends nothing and records nothing. The plan is written to stdout as JSON.',
})
  .argument('procedure', procedureArgument)
  .options(requestOptions)
  .options(machineOption)
  .option('rollback', {
    description:
      'Plan the rollback of the latest attempt, for procedure rollback. The Hub kept its input values, so give no --with, --from or --on-failure.',
    type: 'boolean',
  })
  .options(fleetOption)
  .options(databaseOption)
  .result<ProcedurePlan | RollbackPlan>({ views: { json: json() } })
  .action(planForProcedure);

export const procedureRunCommand = new Command('run', {
  description:
    'Run a procedure under the digest of its reviewed plan, and follow it until it ends. The Hub serving the database (handspike-hub serve) plans from its Fleet configuration checkout (serve --fleet) and runs it, so it must be running. The digest approves the whole run, network changes included. Interrupting the command leaves the procedure running. Exits 0 when the procedure completes, and with a failure status when it stops, rolled back or not, or does not start. When a failed step rolls back, it follows the rollback too. What the run did is written to stdout as JSON.',
})
  .argument('procedure', procedureArgument)
  .option('digest', {
    description:
      'The digest of the plan you reviewed, with the same inputs, --from, --on-failure and --machine.',
    required: true,
    type: 'string',
    validate: planDigestSchema,
  })
  .options(requestOptions)
  .options(machineOption)
  .options(databaseOption)
  .result<ProcedureRunResult>({ views: { json: json() } })
  .action(runProcedure);

export const procedureRollbackCommand = new Command('rollback', {
  description:
    'Roll back the latest attempt of a procedure under the digest of its reviewed plan (procedure plan --rollback), and follow it until it ends. It runs the down of each step the attempt has in place, the last stage first, whether the latest run stopped or completed. The Hub serving the database (handspike-hub serve) plans from its Fleet configuration checkout (serve --fleet) and runs it, so it must be running. Interrupting the command leaves the rollback running. Exits 0 when the attempt was rolled back, and with a failure status when the rollback stops or does not start. What the rollback did is written to stdout as JSON.',
})
  .argument('procedure', procedureArgument)
  .option('digest', {
    description: 'The digest of the rollback plan you reviewed, with the same --machine.',
    required: true,
    type: 'string',
    validate: planDigestSchema,
  })
  .options(machineOption)
  .options(databaseOption)
  .result<ProcedureRollbackResult>({ views: { json: json() } })
  .action(rollBackProcedure);

export const procedureStatusCommand = new Command('status', {
  description:
    'Show what procedures did. Without a name, list each procedure that has run with the state of its latest run, or of the rollback since. With one, show its latest run: the inputs, each stage with its Nodes, the status of each step on each Node, and why it stopped. When a rollback followed that run, show each down and what the rollback left in place too. Reads the Hub database, so it works while the Hub is not serving. The result is written to stdout as JSON.',
})
  .argument('procedure', { ...procedureArgument, required: false })
  .options(databaseOption)
  .result<ProcedureStatusResult>({ views: { json: json() } })
  .action(showProcedures);

/** Only the operator on the Hub starts a procedure, so a Node's CLI has no such command. */
export const procedureCommand = new Command('procedure', {
  description:
    'Plan, run, roll back and read procedures: ordered work across Nodes that the Fleet configuration declares under fleet/procedures.',
})
  .command(procedurePlanCommand)
  .command(procedureRunCommand)
  .command(procedureRollbackCommand)
  .command(procedureStatusCommand);
