import type { ActionHandler } from '@loomcli/core';

import { capture, captureContext } from '../capture/run.js';
import type { CaptureOutcome } from '../capture/types.js';
import type { appsCommand } from '../commands/apps.js';
import { loadFleet, locateRepo } from '../fleet/repo.js';
import { targetHost } from '../fleet/target.js';
import { compose } from '../layers/compose.js';
import { appDeclaration } from '../plan/apps.js';
import type { App } from '../plan/apps.js';
import { appsSchema, document } from '../plan/schemas.js';
import { observed } from '../plan/types.js';
import { apps } from '../providers/apps.js';
import { readCapture } from '../state/store.js';

export const listApps: ActionHandler<typeof appsCommand> = async ({
  args,
  host,
  options,
  out,
  signal,
}) => {
  const fleet = await loadFleet(locateRepo(options.repo, host.cwd));
  const target = await targetHost(fleet, args.host, host.home);
  if (!apps.appliesTo(target.host)) {
    await out.info(
      `${target.host.name} runs ${target.host.os}; handspike tracks apps on macOS only.`,
    );
    return out.results([]);
  }

  // This machine is observed now, read-only and without writing state; any other host is read from its last capture.
  let outcome: CaptureOutcome | undefined;
  if (target.local && !options['from-state']) {
    [outcome] = await capture([apps], captureContext(host, target.host, signal));
  } else {
    const stored = await readCapture(fleet.repo, target.host.name);
    if (stored.capturedAt === null) {
      return out.fatal(
        `${target.host.name} has never been captured. Run handspike capture on it first.`,
      );
    }
    await out.info(`Apps on ${target.host.name} as of its capture at ${stored.capturedAt}.`);
    outcome = stored.outcomes.get('apps');
  }
  const found = observed<{ apps: (App & { version: string | null })[] }>(
    new Map(outcome ? [['apps', outcome]] : []),
    'apps',
  );
  if (found === undefined) {
    return out.fatal(
      `No apps were captured for ${target.host.name}: ${outcome?.summary ?? 'the capture has no apps'}.`,
    );
  }

  const declared = document((await compose(fleet.repo, target.host)).data, 'apps', appsSchema);
  const rows = found.apps
    .map((app) => ({
      name: app.name,
      version: app.version ?? '',
      source: app.source,
      declared: appDeclaration(declared, app) ?? 'unmanaged',
    }))
    .toSorted((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
  await out.results(rows);
};
