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
};

/**
 * Where a child goes:
 *
 * - `loom`: Loom's own child runs unchanged.
 * - `loom-fallback`: Loom's child runs after a warning that the Agent is installed in the console
 *   user's login session, so it starts at login and stops at logout, and that `sudo handspike-agent
 *   service install --account <account>` installs it to start at boot.
 * - `daemon`: the Agent's plugin carries the child out on the LaunchDaemon, and Loom's never runs.
 * - `needs-root`: refused with `DaemonNeedsRootError`.
 * - `root-without-daemon`: refused, since Loom's child as root would act on root's own login
 *   session; the message says to run it as the account the Agent manages.
 */
export type Route = 'daemon' | 'loom' | 'loom-fallback' | 'needs-root' | 'root-without-daemon';

/**
 * The route of one child. On every platform but macOS it is `loom`. On macOS:
 *
 * | Child | Daemon installed | Root | Route |
 * |---|---|---|---|
 * | `install` | any | yes | `daemon` |
 * | `install` | yes | no | `needs-root` |
 * | `install` | no | no | `loom-fallback` |
 * | `status` | yes | any | `daemon` |
 * | `status` | no | any | `loom` |
 * | any other | yes | yes | `daemon` |
 * | any other | yes | no | `needs-root` |
 * | any other | no | yes | `root-without-daemon` |
 * | any other | no | no | `loom` |
 */
export function routeServiceChild(_facts: RouteFacts): Route {
  throw new Error('not implemented');
}
