import { capture, captureContext } from '@handspike/engine/capture/run.js';
import { loadFleet, locateRepo } from '@handspike/engine/fleet/repo.js';
import { targetHost } from '@handspike/engine/fleet/target.js';
import { compose } from '@handspike/engine/layers/compose.js';
import { captureScope } from '@handspike/engine/layers/root.js';
import { providers } from '@handspike/engine/providers/index.js';
import { writeCapture } from '@handspike/engine/state/store.js';
import type { ActionHandler } from '@loomcli/core';

import Package from '../../package.json' with { type: 'json' };
import type { captureCommand } from '../commands/capture.js';

export const captureHost: ActionHandler<typeof captureCommand> = async ({
  host,
  options,
  out,
  signal,
}) => {
  const fleet = await loadFleet(locateRepo(options.repo, host.cwd));
  const target = await targetHost(fleet, options.host, host.home);
  if (!target.local) {
    return out.fatal(
      `${target.host.name} is not this Node. Handspike captures only the Node it runs on for now; run handspike capture on ${target.host.name}.`,
    );
  }
  const selected =
    options.only.length === 0 ? providers : providers.filter((p) => options.only.includes(p.id));
  const scope = captureScope(await compose(fleet.repo, target.host));
  const outcomes = await capture(selected, captureContext(host, target.host, signal, scope));
  const written = await writeCapture(
    fleet.repo,
    {
      host: target.host.name,
      capturedAt: new Date().toISOString(),
      handspikeVersion: Package.version,
    },
    outcomes,
  );
  await out.results(outcomes);
  const failed = outcomes.filter((o) => o.status === 'failed').length;
  await out.info(`Wrote ${written.length} files to state/${target.host.name}/.`);
  if (failed > 0) {
    out.fatal(`${failed} providers failed; their previous state was kept. See the table for why.`);
  }
};
