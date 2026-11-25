import type { ActionHandler } from '@loomcli/core';
import { createTwoFilesPatch } from 'diff';

import { capture, captureContext } from '../capture/run.js';
import type { planCommand } from '../commands/plan.js';
import { loadFleet, locateRepo } from '../fleet/repo.js';
import { targetHost } from '../fleet/target.js';
import { compose } from '../layers/compose.js';
import { captureScope } from '../layers/root.js';
import { plan } from '../plan/index.js';
import { actions } from '../plan/types.js';
import { providers } from '../providers/index.js';
import { readCapture } from '../state/store.js';

export const planHost: ActionHandler<typeof planCommand> = async ({
  host,
  options,
  out,
  signal,
}) => {
  const fleet = await loadFleet(locateRepo(options.repo, host.cwd));
  const target = await targetHost(fleet, options.host, host.home);

  const composed = await compose(fleet.repo, target.host);
  let observations;
  if (options['from-state'] || !target.local) {
    const stored = await readCapture(fleet.repo, target.host.name);
    if (stored.capturedAt === null) {
      return out.fatal(
        `${target.host.name} has never been captured. Run handspike capture on it first.`,
      );
    }
    await out.info(`Planning against the capture from ${stored.capturedAt}.`);
    observations = stored.outcomes;
  } else {
    const outcomes = await capture(
      providers,
      captureContext(host, target.host, signal, captureScope(composed)),
    );
    observations = new Map(outcomes.map((o) => [o.provider, o]));
  }

  const changes = await plan(composed, observations, options.only);
  await out.results(changes.map(({ file: _file, ...row }) => row));

  if (options.diff) {
    for (const change of changes) {
      if (change.file === undefined) {
        continue;
      }
      const { path, before, after } = change.file;
      await out.print(
        createTwoFilesPatch(
          before === null ? '/dev/null' : path,
          path,
          before ?? '',
          after,
          'now',
          'after apply',
        ),
      );
    }
  }

  const counts = actions
    .map((a) => [a, changes.filter((c) => c.action === a).length] as const)
    .filter(([, n]) => n > 0);
  await out.info(
    counts.length === 0
      ? `${target.host.name} matches its layers.`
      : `${target.host.name}: ${counts.map(([a, n]) => `${n} ${a}`).join(', ')}. Nothing was changed.`,
  );
};
