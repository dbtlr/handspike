import { plugin } from '@loomcli/core';
import type { Plugin, PluginOptions } from '@loomcli/core';

// The plugin that gives the Agent its LaunchDaemon on macOS beside Loom's service plugin. It adds
// one global option and one middleware; it adds no command, so the `service` group stays Loom's.

const options = {
  account: {
    description:
      'The account the Agent runs as, for service install as root on macOS. Every other command ignores it.',
    env: 'HANDSPIKE_AGENT_ACCOUNT',
    type: 'string',
  },
} satisfies PluginOptions;

/**
 * The Agent's LaunchDaemon plugin. Its middleware runs before every command and passes on at once
 * unless the command is a child of `service` on macOS; for those it routes by `routeServiceChild`.
 *
 * OPEN FORK: the account comes from a global `--account` option, because the Hub installs the
 * daemon over its own SSH account with sudo, so `SUDO_USER` names the Hub's account, not the
 * managed one. The other options are an environment variable alone, which sudo's `env_reset` drops
 * unless the sudo rule allows setting it, and the owner of the Agent's binary.
 */
export function launchDaemon(): Plugin<typeof options> {
  return plugin('@handspike/agent/launch-daemon', {
    middleware: { activate: 'always', load: () => import('./middleware.js') },
    options,
  });
}
