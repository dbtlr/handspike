import { plugin } from '@loomcli/core';
import type { Plugin, PluginOptions } from '@loomcli/core';

// The plugin that gives the Agent its LaunchDaemon on macOS beside Loom's service plugin, and
// checks lingering after Loom installs the Agent's unit on Linux. It adds three global options and
// one middleware; it adds no command, so the `service` group stays Loom's.
//
// The options are flags with no environment binding. Root installs the daemon through sudo, whose
// `env_reset` drops the caller's variables, and `SUDO_USER` names the account that ran sudo, which
// over the Hub's SSH is the Hub's account, not the managed one. They are named apart from `serve`'s
// `--state` and `--listen`, since Loom refuses a global option that shares a Command option's name.

const options = {
  account: {
    description:
      'The account the Agent runs as, for service install as root on macOS. Other commands ignore it.',
    type: 'string',
  },
  'unit-listen': {
    description:
      'The address the installed LaunchDaemon listens on, for service install as root on macOS. Defaults to the address the installed daemon names, else the Agent default.',
    type: 'string',
  },
  'unit-state': {
    description:
      'The state folder the installed LaunchDaemon uses, for service install as root on macOS. Defaults to the folder the installed daemon names, else handspike-agent under the account .local/state.',
    type: 'string',
  },
} satisfies PluginOptions;

/**
 * The Agent's service plugin. Its middleware runs before every command and passes on at once unless
 * the command is a child of `service`: on macOS it routes the child by `routeServiceChild`, and on
 * Linux it runs `ensureLingering` after Loom's `install` succeeds.
 *
 * On macOS the daemon's pinned values resolve as Loom's units' do (see `serviceEnvironment`), from
 * the flags instead of the installer's environment: `HANDSPIKE_AGENT_STATE` is `--unit-state`,
 * else the installed daemon's value, else `<home>/.local/state/handspike-agent` from the account's
 * record; `HANDSPIKE_AGENT_LISTEN` is `--unit-listen`, else the installed daemon's, else unset.
 */
export function launchDaemon(): Plugin<typeof options> {
  return plugin('@handspike/agent/launch-daemon', {
    middleware: { activate: 'always', load: () => import('./middleware.js') },
    options,
  });
}
