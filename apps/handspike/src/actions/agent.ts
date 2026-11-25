import type { ActionHandler } from '@loomcli/core';

import type { Operation } from '../apply/ops.js';
import { applyOperations, backupDirFor } from '../apply/run.js';
import { capture, captureContext } from '../capture/run.js';
import type { apply as applyCommand, capture as captureCommand } from '../commands/agent.js';
import { hostSchema } from '../fleet/schema.js';
import { providers } from '../providers/index.js';
import { stableJson } from '../state/store.js';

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
    operations: Operation[];
  };
  const parsed = hostSchema.safeParse(request.host);
  if (!parsed.success) {
    return out.fatal('The host description on stdin is not a valid host.');
  }
  const ctx = captureContext(host, parsed.data, signal);
  const results = await applyOperations(
    { ...ctx, backupDir: backupDirFor(host.home, new Date()), starting: async () => {} },
    request.operations,
  );
  await out.print(stableJson(results).trimEnd());
};
