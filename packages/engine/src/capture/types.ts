import type { Executor, RunOptions, RunResult } from '../executor/executor.js';
import type { Host } from '../fleet/schema.js';
import type { KeptThing } from '../formula/drift.js';
import type { SudoCommand } from '../inventory/permissions.js';
import type { PackageScope, PackageObservation } from '../packages/schema.js';
import type { KeyLocation } from '../settings/schema.js';

export type { RunResult } from '../executor/executor.js';

/** What the layers tell capture to look at on the host. The controller composes it and passes it in. */
export type CaptureScope = {
  jobs?: readonly string[] | undefined;
  /** Asks whether the account may run every command as root without a password. */
  fullPasswordlessSudo?: boolean | undefined;
  passwordlessSudo?: readonly SudoCommand[] | undefined;
  needsFacts?: readonly string[] | undefined;
  packages?: PackageScope | undefined;
  keys?: readonly KeyLocation[] | undefined;
  files?: readonly string[] | undefined;
};

/** Everything a capture source may read while it captures. A capture source never writes. */
export type CaptureContext = {
  /** Prior availability only. Every capture lists local installations afresh. */
  packageCache?: PackageObservation | undefined;
  packageNeeds?: readonly string[] | undefined;
  packages?: PackageScope | undefined;
  keys?: readonly KeyLocation[] | undefined;
  kept?: readonly KeptThing[] | undefined;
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
  /** The home-relative files and links the scopes declare, which capture reads; the controller passes them in. */
  files: readonly string[];
  /**
   * The executor over the machine being captured. A capture source that reads files reads them through
   * it and the path rule, never through `node:fs`, so what it sees is that machine's
   * tree under the executor's home. A lint rule bans `node:fs` under capture.
   */
  executor: Executor;
  /** Aborts when the capture must stop, such as at its time bound; `run` ends its program then. */
  signal: AbortSignal;
  /** Shares one expensive read between capture sources in the same capture. */
  memo<T>(key: string, read: () => Promise<T>): Promise<T>;
};

export type Observation =
  /**
   * The source read the host. `data` is home-relative and stable across runs. No source redacts
   * it: a whole file is recorded as its hash and metadata, never as text.
   */
  | { status: 'captured'; summary: string; data: unknown }
  /** What the source reads is not on this host. */
  | { status: 'absent'; summary: string };

/**
 * A capture source: the stable identity of one capture outcome and of the `observed` entries of
 * the Agent's state-shift log that hold it. A primitive or a lane supplies one or more,
 * each measuring one thing about the Node, such as the files the Fleet configuration declares.
 */
export type CaptureSource = {
  /**
   * Stable id, which keys the Node's state on the Hub. It never changes, since an outcome under a
   * new id starts that source's history over.
   */
  id: string;
  description: string;
  /** False when the source cannot apply to this host at all, such as a macOS-only reader off macOS. */
  appliesTo(host: Host): boolean;
  capture(ctx: CaptureContext): Promise<Observation>;
};

/**
 * One capture source's outcome in a capture, as the Agent logs and reports it. `provider` names
 * the source: the field keeps the name it had before capture sources were named, because the
 * report only grows and the Hub folds the entries already logged by it.
 */
export type CaptureOutcome =
  | ({ provider: string } & Observation)
  | { provider: string; status: 'skipped'; summary: string }
  | { provider: string; status: 'failed'; summary: string };
