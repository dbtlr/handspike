import type { ActionHandler } from '@loomcli/core';

import { rulesFor, skillsFor } from '../agents/content.js';
import type { composeCommand } from '../commands/compose.js';
import { loadFleet, locateRepo } from '../fleet/repo.js';
import { targetHost } from '../fleet/target.js';
import { adapters } from '../harness/index.js';
import { compose } from '../layers/compose.js';
import { desiredTools } from '../plan/mise.js';
import { renderShell } from '../plan/shell.js';
import { stableJson } from '../state/store.js';

export const composeHost: ActionHandler<typeof composeCommand> = async ({ host, options, out }) => {
  const fleet = await loadFleet(locateRepo(options.repo, host.cwd));
  const { host: target } = await targetHost(fleet, options.host, host.home);
  const composed = await compose(fleet.repo, target);
  const shell = await renderShell(composed);
  await out.print(
    stableJson({
      host: target.name,
      layers: composed.layers,
      data: composed.data,
      files: Object.fromEntries([...composed.files.values()].map((f) => [f.path, f.layer])),
      rendered: {
        shell: Object.fromEntries(shell.map((f) => [f.path, f.fragments])),
        miseTools: desiredTools(composed),
        agents: Object.fromEntries(
          adapters
            .filter((a) => target.harnesses.includes(a.name))
            .map((a) => [
              a.name,
              {
                rules: rulesFor(composed.agents, target, a).map((r) => r.path),
                skills: skillsFor(composed.agents, target, a).map((s) => s.name),
              },
            ]),
        ),
      },
    }).trimEnd(),
  );
};
