import { capture, captureContext } from '@handspike/engine/capture/run.js';
import { backupDirFor } from '@handspike/engine/executor/backup.js';
import { localExecutor } from '@handspike/engine/executor/local.js';
import { loadFleet, locateRepo } from '@handspike/engine/fleet/repo.js';
import { targetHost } from '@handspike/engine/fleet/target.js';
import { describeOperation, runOperations } from '@handspike/engine/formula/run.js';
import { builtInFormulas } from '@handspike/engine/formulas/index.js';
import { compose } from '@handspike/engine/layers/compose.js';
import { captureScope } from '@handspike/engine/layers/root.js';
import { plan } from '@handspike/engine/plan/index.js';
import { planRun } from '@handspike/engine/plan/run.js';
import { providers } from '@handspike/engine/providers/index.js';
import { writeCapture } from '@handspike/engine/state/store.js';
import type { ActionHandler } from '@loomcli/core';
import { table } from '@loomcli/plugins/table';
import { confirm } from '@loomcli/prompts';

import Package from '../../package.json' with { type: 'json' };
import type { applyCommand } from '../commands/apply.js';
import type { PlanRow } from '../commands/plan.js';

const planTable = table<PlanRow>({
  columns: [
    { key: 'provider', header: 'PROVIDER' },
    { key: 'action', header: 'ACTION' },
    { key: 'item', header: 'ITEM' },
    { key: 'detail', header: 'DETAIL' },
  ],
});

export const applyHost: ActionHandler<typeof applyCommand> = async (context) => {
  const { host, options, out, signal } = context;
  const fleet = await loadFleet(locateRepo(options.repo, host.cwd));
  const target = await targetHost(fleet, options.host, host.home);
  if (!target.local) {
    return out.fatal(
      `${target.host.name} is not this Node. Handspike applies only on the Node it runs on for now; run handspike apply on ${target.host.name}.`,
    );
  }
  // A fresh context per capture, so the capture after apply does not reuse reads from before it.
  const composed = await compose(fleet.repo, target.host);
  const fresh = () => captureContext(host, target.host, signal, captureScope(composed));
  const recapture = async () => {
    const outcomes = await capture(providers, fresh());
    await writeCapture(
      fleet.repo,
      {
        host: target.host.name,
        capturedAt: new Date().toISOString(),
        handspikeVersion: Package.version,
      },
      outcomes,
    );
    return new Map(outcomes.map((o) => [o.provider, o]));
  };

  const changes = await plan(composed, await recapture(), options.only, host.home);
  const applicable = changes.filter((c) => c.op !== undefined);
  const later = changes.filter((c) => c.op === undefined && c.action !== 'unmanaged');
  if (later.length > 0) {
    await out.info(
      `${later.length} planned changes cannot be applied yet: ${later.map((c) => c.item).join(', ')}.`,
    );
  }
  if (applicable.length === 0) {
    await out.info(`${target.host.name} has nothing to apply.`);
    return out.results([]);
  }

  await out.render(
    applicable.map(({ file: _f, op: _o, ...row }) => row),
    planTable,
  );
  const ops = planRun(applicable, options.only);
  await out.info(
    `This runs, in order:\n${ops.map((op, i) => `${i + 1}. ${describeOperation(builtInFormulas, op)}`).join('\n')}`,
  );
  const go = await confirm(context, {
    message: `Apply ${ops.length} operations to ${target.host.name}?`,
    default: false,
    option: 'yes',
  });
  if (!go) {
    await out.info('Nothing was changed.');
    return out.results([]);
  }

  const results = await runOperations(
    {
      executor: localExecutor(host, signal),
      formulas: builtInFormulas,
      backupDir: backupDirFor(host.home, new Date()),
      secrets: [],
      starting: (_id, description) => out.info(`→ ${description}`),
    },
    ops,
  );
  await out.results(results);

  const after = await plan(composed, await recapture(), options.only, host.home);
  const remaining = after.filter((c) => c.op !== undefined).length;
  await out.info(
    remaining === 0
      ? `${target.host.name} now matches its layers${options.only.length > 0 ? ` for ${options.only.join(', ')}` : ''}. State recaptured.`
      : `${remaining} changes still pending; run handspike plan to see them. State recaptured.`,
  );
  const failed = results.filter((r) => r.status === 'failed').length;
  const skipped = results.filter((r) => r.status === 'skipped').length;
  if (failed > 0) {
    out.fatal(
      `${failed} operations failed${skipped > 0 ? `, and ${skipped} that need them were skipped` : ''}; see the table for why. The others completed.`,
    );
  }
};
