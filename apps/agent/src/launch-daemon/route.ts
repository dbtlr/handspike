// Which code serves each `service` child. Loom's service plugin owns the `service` group and picks
// its backend by platform alone; the Agent's plugin (`./plugin.ts`) runs before each child and
// either lets Loom's child run, or takes the child over for the LaunchDaemon.

/** The children of Loom's `service` group. */
export const serviceChildren = [
  'install',
  'uninstall',
  'start',
  'stop',
  'restart',
  'status',
] as const;

export type ServiceChild = (typeof serviceChildren)[number];

/** What decides a child's route. */
export type RouteFacts = {
  readonly platform: string;
  readonly child: ServiceChild;
  /** Whether the process runs as root, user ID 0. */
  readonly root: boolean;
  /** Whether the LaunchDaemon's file is in `/Library/LaunchDaemons`. */
  readonly daemonInstalled: boolean;
  /**
   * Whether the running account's login-session agent from Loom's plugin is installed: its file in
   * the caller's own home. Read only for a caller other than root; root reads nothing in a home.
   */
  readonly guiAgentInstalled: boolean;
};

/**
 * Where a child goes:
 *
 * - `loom`: Loom's own child runs unchanged.
 * - `loom-fallback`: Loom's child runs after a warning that the Agent is installed in the account's
 *   login session, so it starts at login and stops at logout, and that `sudo handspike-agent service
 *   install --account <account> --unit-state <folder>` installs it to start at boot, `<folder>`
 *   being the state folder the login-session agent pins, so a move to the daemon keeps the state.
 * - `daemon`: the Agent's plugin carries the child out on the LaunchDaemon, and Loom's never runs.
 * - `needs-root`: refused with `DaemonNeedsRootError`.
 * - `root-without-daemon`: refused, since Loom's child as root would act on root's own login
 *   session, or, for `status`, would read the unit file in the managed account's home, which root
 *   never touches. The message says to run it as the account the Agent manages; for `status` it says
 *   no LaunchDaemon is installed and that the account runs `service status` itself to see a
 *   login-session agent.
 */
export type Route = 'daemon' | 'loom' | 'loom-fallback' | 'needs-root' | 'root-without-daemon';

/**
 * The route of one child. On every platform but macOS it is `loom`. On macOS, first match wins:
 *
 * | Child | Root | Daemon installed | Login agent installed | Route |
 * |---|---|---|---|---|
 * | `status` | any | yes | any | `daemon` |
 * | `status` | yes | no | any | `root-without-daemon` |
 * | `status` | no | no | any | `loom` |
 * | `install` | yes | any | any | `daemon` |
 * | `install` | no | yes | any | `needs-root` |
 * | `install` | no | no | any | `loom-fallback` |
 * | `uninstall` | no | any | yes | `loom` |
 * | any other | yes | yes | any | `daemon` |
 * | any other | no | yes | any | `needs-root` |
 * | any other | yes | no | any | `root-without-daemon` |
 * | any other | no | no | any | `loom` |
 *
 * So a non-root `uninstall` removes the account's login-session agent even when the daemon is
 * installed, which is how an operator settles the two being installed at once. On macOS a non-root
 * `uninstall` that removes the login-session agent says afterwards that `sudo handspike-agent
 * service install --account <account> --unit-state <folder>` moves the Agent to the daemon with
 * the state folder the removed agent pinned.
 */
export function routeServiceChild({
  child,
  daemonInstalled,
  guiAgentInstalled,
  platform,
  root,
}: RouteFacts): Route {
  if (platform !== 'darwin') {
    return 'loom';
  }
  if (child === 'status') {
    if (daemonInstalled) {
      return 'daemon';
    }
    // Loom's status reads the account's unit file in its home, and root reads nothing there.
    return root ? 'root-without-daemon' : 'loom';
  }
  if (child === 'install') {
    if (root) {
      return 'daemon';
    }
    return daemonInstalled ? 'needs-root' : 'loom-fallback';
  }
  if (child === 'uninstall' && !root && guiAgentInstalled) {
    return 'loom';
  }
  if (daemonInstalled) {
    return root ? 'daemon' : 'needs-root';
  }
  return root ? 'root-without-daemon' : 'loom';
}
