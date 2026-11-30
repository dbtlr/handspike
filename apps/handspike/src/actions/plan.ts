import { capture, captureContext } from '@handspike/engine/capture/run.js';
import { loadFleet, locateRepo } from '@handspike/engine/fleet/repo.js';
import { targetHost } from '@handspike/engine/fleet/target.js';
import { compose } from '@handspike/engine/layers/compose.js';
import { captureScope } from '@handspike/engine/layers/root.js';
import { plan } from '@handspike/engine/plan/index.js';
import { actions } from '@handspike/engine/plan/types.js';
import { providers } from '@handspike/engine/providers/index.js';
import { readCapture } from '@handspike/engine/state/store.js';
import type { ActionHandler } from '@loomcli/core';
import { createTwoFilesPatch } from 'diff';

import type { planCommand } from '../commands/plan.js';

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

  // This machine's home is the Node's only when the Node is this machine: a stored capture of
  // another Node does not record its home, so that plan compares as written (ADR-0039).
  const changes = await plan(
    composed,
    observations,
    options.only,
    target.local ? host.home : undefined,
  );
  // An operation's inputs hold declared values unredacted, so plan shows the change, not its operation.
  await out.results(changes.map(({ file: _file, op: _op, ...row }) => row));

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
