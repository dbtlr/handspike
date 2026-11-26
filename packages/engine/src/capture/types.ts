import type { Host } from '../fleet/schema.js';

/** What the layers tell capture to look at on the host. The controller composes it and passes it in. */
export type CaptureScope = {
  workspaceRoot?: string | undefined;
  files?: readonly string[] | undefined;
};

/** What one child program produced. `undefined` from `run` means the program could not start. */
export type RunResult = {
  code: number;
  stdout: string;
  stderr: string;
};

/** Everything a provider may read while it captures. Providers never write. */
export type CaptureContext = {
  /** The fleet host being captured. */
  host: Host;
  /** The home folder on the machine being captured. */
  home: string;
  env: Readonly<Record<string, string | undefined>>;
  /** Runs a program with no shell. Resolves `undefined` when the program is not installed. */
  run(
    command: string,
    args: readonly string[],
    options?: {
      cwd?: string | undefined;
      input?: string | undefined;
      env?: Record<string, string> | undefined;
    },
  ): Promise<RunResult | undefined>;
  /** Where the layers say workspaces live, home-relative (`~/workspaces`); the controller passes it in. */
  workspaceRoot: string;
  /** The home-relative config files the layers own (`files/`), which capture reads; the controller passes them in. */
  files: readonly string[];
  /** Shares one expensive read, such as `brew info`, between providers in the same capture. */
  memo<T>(key: string, read: () => Promise<T>): Promise<T>;
};

export type Observation =
  /** The provider read the host. `data` is redacted, home-relative, and stable across runs. */
  | { status: 'captured'; summary: string; data: unknown }
  /** The tool the provider reads is not on this host. */
  | { status: 'absent'; summary: string };

export type Provider = {
  /** Stable id, also the state file name: `state/<host>/<id>.json`. */
  id: string;
  description: string;
  /** False when the provider cannot apply to this host at all, such as `apps` off macOS. */
  appliesTo(host: Host): boolean;
  capture(ctx: CaptureContext): Promise<Observation>;
};

/** One provider's outcome in a capture, as the agent reports it. */
export type CaptureOutcome =
  | ({ provider: string } & Observation)
  | { provider: string; status: 'skipped'; summary: string }
  | { provider: string; status: 'failed'; summary: string };
