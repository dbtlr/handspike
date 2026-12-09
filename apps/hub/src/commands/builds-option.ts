import { optionSet } from '@loomcli/core';

/**
 * `--builds`, the Hub's builds folder (ADR-0040), which every command that places the Agent or the
 * CLI takes: it holds `<version>/handspike-agent-<target>` and `<version>/handspike-<target>`.
 */
export const buildsOption = optionSet({
  builds: {
    description:
      'The builds folder, which holds <version>/handspike-agent-<target> and <version>/handspike-<target> for each build target. Defaults to builds beside the database.',
    env: 'HANDSPIKE_HUB_BUILDS',
    type: 'string',
  },
});
