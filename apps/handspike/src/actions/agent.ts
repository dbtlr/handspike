import { capture, captureContext } from '@handspike/engine/capture/run.js';
import { backupDirFor } from '@handspike/engine/executor/backup.js';
import { localExecutor } from '@handspike/engine/executor/local.js';
import { hostSchema } from '@handspike/engine/fleet/schema.js';
import { operationSchema } from '@handspike/engine/formula/formula.js';
import { runOperations } from '@handspike/engine/formula/run.js';
import { builtInFormulas } from '@handspike/engine/formulas/index.js';
import { providers } from '@handspike/engine/providers/index.js';
import { stableJson } from '@handspike/engine/state/store.js';
import type { ActionHandler } from '@loomcli/core';

import type { apply as applyCommand, capture as captureCommand } from '../commands/agent.js';

export const agentCapture: ActionHandler<typeof captureCommand> = async ({
  args,
  host,
  out,
  signal,
}) => {
  // The request is a host, optionally with the workspace root and owned files its layers declare.
  const { workspaceRoot, files, ...described } = JSON.parse(await args.host.text()) as {
    workspaceRoot?: string;
    files?: string[];
  };
  const parsed = hostSchema.safeParse(described);
  if (!parsed.success) {
    return out.fatal('The host description on stdin is not a valid host.');
  }
  await out.print(
    stableJson(
      await capture(providers, captureContext(host, parsed.data, signal, { workspaceRoot, files })),
    ).trimEnd(),
  );
};

export const agentApply: ActionHandler<typeof applyCommand> = async ({
  args,
  host,
  out,
  signal,
}) => {
  const request = JSON.parse(await args.request.text()) as {
    host: unknown;
    operations: unknown;
  };
  const parsed = hostSchema.safeParse(request.host);
  if (!parsed.success) {
    return out.fatal('The host description on stdin is not a valid host.');
  }
  const operations = operationSchema.array().safeParse(request.operations);
  if (!operations.success) {
    const [issue] = operations.error.issues;
    return out.fatal(
      `The operations on stdin are not valid operations: ${issue?.path.join('.') || 'operations'}: ${issue?.message ?? 'not an array'}. Each needs an id, a formula, a formulaVersion, inputs, and requires.`,
    );
  }
  const results = await runOperations(
    {
      executor: localExecutor(host, signal),
      formulas: builtInFormulas,
      backupDir: backupDirFor(host.home, new Date()),
      secrets: [],
      starting: async () => {},
    },
    operations.data,
  );
  await out.print(stableJson(results).trimEnd());
};
