import type { ActionHandler } from '@loomcli/core';

import Package from '../../package.json' with { type: 'json' };
import { capture, captureContext } from '../capture/run.js';
import type { captureCommand } from '../commands/capture.js';
import { loadFleet, locateRepo } from '../fleet/repo.js';
import { targetHost } from '../fleet/target.js';
import { compose } from '../layers/compose.js';
import { captureScope } from '../layers/root.js';
import { providers } from '../providers/index.js';
import { writeCapture } from '../state/store.js';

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
      `${target.host.name} is not this machine. Remote capture over SSH arrives in phase 7; run handspike capture on ${target.host.name} for now.`,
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
