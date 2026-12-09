import type { Executor, RunOptions, RunResult } from '../executor/executor.js';
import type { Host } from '../fleet/schema.js';

export type { RunResult } from '../executor/executor.js';

/** What the layers tell capture to look at on the host. The controller composes it and passes it in. */
export type CaptureScope = {
  workspaceRoot?: string | undefined;
  files?: readonly string[] | undefined;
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
    options?: RunOptions,
  ): Promise<RunResult | undefined>;
  /** Where the layers say workspaces live, home-relative (`~/workspaces`); the controller passes it in. */
  workspaceRoot: string;
  /** The home-relative config files the layers own (`files/`), which capture reads; the controller passes them in. */
  files: readonly string[];
  /**
   * The executor over the machine being captured. A provider that reads files reads them through
   * it and the path rule (ADR-0034), never through `node:fs`, so what it sees is that machine's
   * tree under the executor's home. A lint rule bans `node:fs` under capture, providers, and harness.
   */
  executor: Executor;
  /** Aborts when the capture must stop, such as at its time bound; `run` ends its program then. */
  signal: AbortSignal;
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
