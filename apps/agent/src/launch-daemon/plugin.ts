import { plugin } from '@loomcli/core';
import type { Plugin, PluginOptions } from '@loomcli/core';

import type { DaemonLayout } from './manage.js';

// The plugin that gives the Agent its LaunchDaemon on macOS beside Loom's service plugin, and
// checks lingering after Loom installs the Agent's unit on Linux. It adds four global options and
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
      'The address the installed LaunchDaemon listens on, as host:port, for service install as root on macOS. It must be a loopback address, such as 127.0.0.1:7421. Defaults to the address the installed daemon names, else the Agent default.',
    type: 'string',
  },
  'unit-program': {
    description:
      'The program the installed LaunchDaemon runs, an absolute path to an existing file, for service install as root on macOS. Defaults to the running program. Lets root install a daemon that runs the account copy without running that copy itself.',
    type: 'string',
  },
  'unit-state': {
    description:
      'The state folder the installed LaunchDaemon uses, an absolute path, for service install as root on macOS. Defaults to the folder the installed daemon names when it runs as the same account, else handspike-agent/state under the account .local/state.',
    type: 'string',
  },
} satisfies PluginOptions;

/**
 * The Agent's service plugin. Its middleware runs before every command and passes on at once unless
 * the command is a child of `service`: on macOS it routes the child by `routeServiceChild`, and on
 * Linux it runs `ensureLingering` after Loom's `install` succeeds.
 *
 * On macOS the daemon's pinned values resolve as Loom's units' do (see `serviceEnvironment`), from
 * the flags instead of the installer's environment, and are checked before the job is touched (see
 * `resolveDaemonValues`).
 */
export function launchDaemon(
  settings: {
    /** Where the daemon's files go: `systemLayout` when omitted. Only a test states another. */
    readonly layout?: DaemonLayout;
  } = {},
): Plugin<typeof options> {
  const { layout } = settings;
  return plugin('@handspike/agent/launch-daemon', {
    middleware: {
      activate: 'always',
      load: async () => {
        const loaded = await import('./middleware.js');
        return layout === undefined ? loaded : { default: loaded.daemonMiddleware(layout) };
      },
    },
    options,
  });
}
