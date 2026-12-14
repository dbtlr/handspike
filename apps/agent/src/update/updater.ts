import { readdirSync, renameSync, rmSync } from 'node:fs';
import { basename, join } from 'node:path';

import type { AttemptIdentity, InstanceIdentity } from '@handspike/api/identity.js';
import type { BinaryName, UpdateAnswer } from '@handspike/api/update.js';
import { syncFolder } from '@handspike/service/durable.js';

import { errorCodeText } from '../state/file-system.js';
import type { AgentStatePaths } from '../state/folder.js';
import { cliBeside } from '../state/installed-programs.js';
import {
  completeAttempt,
  discardExpected,
  expectAttempt,
  readUpdateRecord,
} from '../state/update-record.js';
import type { InstalledVersions } from '../state/update-record.js';
import { checkConnectionCall, downloadSet } from './connection-call.js';
import type { BinaryDownload } from './download.js';
import { placeFile } from './place.js';
import { agentAt, cliAt, readUpdateCall, refuse } from './read-call.js';
import type { CallGate, CallReading, Refusal } from './read-call.js';

// The Agent's side of the update call (ADR-0040, ADR-0041): it checks each call, stages what
// differs, and answers at once; then it puts the staged set in place.
//
// The Updater is in one of three phases:
//
// - `idle`: nothing is staged to place.
// - `stopping`: a call staged the Agent's own binary, and the Agent is stopping on purpose to
//   restart: it lets the operation it is working on finish, starts nothing more, and leaves its runs
//   to its next start (ADR-0044). Calls are still taken: one may supersede the staged set, or answer
//   `current` and discard it. The Agent restarts in any case once its work has stopped, placing
//   whatever is staged then, even nothing, since its next start completes or discards the attempt.
// - `placing`: the Agent is putting a set in place, the CLI alone or before it restarts. A call is
//   refused `update_under_way` (step 5).
//
// The update call comes two ways, which share every check from the manifest on, the staging, and
// the answers: `call`, the multipart body of the listener's `POST /api/v1/update`, and
// `connectionCall`, the manifest alone on the Agent connection, whose binaries the Agent downloads
// from the Hub (ADR-0054). One connection call downloads at a time: another that reaches step 5
// meanwhile is refused `update_under_way`, as is a multipart call.
//
// A call that stages the CLI alone, from `idle`, puts it in place at once, without a restart and
// without stopping any run: it then asks the CLI beside the Agent for its version, completes the
// expected attempt when the Agent and the CLI are both at its version or discards it otherwise, and
// reports promptly.
//
// Staging is one synchronous step, so two calls read at the same time are accepted one after the
// other, the later superseding the earlier: the call's folder moves from `incoming/` into
// `staged/`, the update record names its attempt as `expected`, and only then is any earlier set
// in `staged/` removed. A failure before the record is written leaves the earlier set and its
// attempt as they were, and refuses the call `staging_failed`.

/** The answer to an update call with its HTTP status (ADR-0041). */
export type UpdateCallAnswer = { readonly status: 200 | 202 | 422; readonly body: UpdateAnswer };

export type UpdaterOptions = {
  readonly instance: InstanceIdentity;
  readonly paths: Pick<AgentStatePaths, 'incoming' | 'staged' | 'update'>;
  readonly platform: NodeJS.Platform;
  /** The Agent's own binary, or `undefined` when it runs through a runtime and a script. */
  readonly ownBinary: string | undefined;
  /** The Agent's own build target, or `undefined` when it was not built for a release target. */
  readonly target: string | undefined;
  /**
   * The versions that decide what is at a call's version: the ones read at start, with the CLI's as
   * last read. `serve` holds them, and every report names the same CLI version.
   */
  readonly versions: () => InstalledVersions;
  /**
   * Asks the CLI beside the Agent's binary for its version again, as each check-in does, so that
   * `versions` and the next report name it unless a read that started later has, and gives what
   * this read found.
   */
  readonly refreshCliVersion: () => Promise<string | undefined>;
  /** Asks the check-in loop for a prompt report. */
  readonly reportNow: () => void;
  /** Asks `serve` to stop on purpose and then call `placeForRestart`. Called once at most. */
  readonly restart: () => void;
  readonly warn: (message: string) => void;
  /**
   * Downloads a binary from the paired Hub for `connectionCall`, as `hubDownload` does. Absent, a
   * connection call that would stage a binary is refused `download_failed`.
   */
  readonly download?: BinaryDownload | undefined;
};

export type Updater = {
  /** Answers an update call whose `Handspike-Version` header named `senderVersion`. */
  readonly call: (request: Request, senderVersion: string) => Promise<UpdateCallAnswer>;
  /**
   * Answers an update call of the Agent connection (ADR-0054), whose `body` is the manifest alone,
   * from a Hub whose `hello` named `senderVersion`. Downloads each binary it would stage, and
   * answers once every one is checked, before anything is put in place. When `signal` aborts, it
   * stops the download, stages nothing, and leaves any set staged earlier as it was. Never rejects
   * for a call it cannot serve; it refuses it.
   */
  readonly connectionCall: (
    body: unknown,
    senderVersion: string,
    signal: AbortSignal,
  ) => Promise<UpdateCallAnswer>;
  /**
   * Puts the staged set in place, the CLI first and then the Agent, once `serve` has stopped its
   * work; the Agent then exits for its service manager to start it again. A binary that cannot be
   * put in place is a warning, and leaves the rest unplaced.
   */
  readonly placeForRestart: () => Promise<void>;
  /** Resolves when no CLI is being put in place alone. */
  readonly idle: () => Promise<void>;
};

// The set staged now, as the update record's `expected` names it.
type StagedSet = {
  readonly attempt: AttemptIdentity;
  readonly version: string;
  readonly binaries: readonly BinaryName[];
  /** Its folder in `staged/`. */
  readonly folder: string;
};

// Where a binary goes: the Agent's own over its binary, the CLI beside it (ADR-0041).
const targetOf = (name: BinaryName, ownBinary: string): string =>
  name === 'agent' ? ownBinary : cliBeside(ownBinary);

// The order binaries are put in place: the CLI first, so the Agent that starts next finds it.
const placingOrder: readonly BinaryName[] = ['cli', 'agent'];

/** Starts the Updater over the state folder's `incoming/`, `staged/`, and update record. */
export function startUpdater(options: UpdaterOptions): Updater {
  const { instance, paths, platform } = options;
  let phase: 'idle' | 'stopping' | 'placing' = 'idle';
  let staged: StagedSet | undefined;
  let placingAlone: Promise<void> | undefined;

  // Removes every set in `staged/` but `keep`.
  const clearStaged = (keep?: string): void => {
    for (const name of readdirSync(paths.staged)) {
      if (name !== keep) {
        rmSync(join(paths.staged, name), { force: true, recursive: true });
      }
    }
  };

  // Discards the staged set and the attempt the record expects.
  const discard = (): void => {
    clearStaged();
    staged = undefined;
    discardExpected(paths.update, platform);
  };

  // Moves the call's folder into `staged/` and records its attempt, superseding any earlier set.
  const stage = (
    folder: string,
    attempt: AttemptIdentity,
    version: string,
    binaries: readonly BinaryName[],
  ): Refusal | undefined => {
    const name = basename(folder);
    const into = join(paths.staged, name);
    try {
      renameSync(folder, into);
      syncFolder(paths.staged, platform);
      expectAttempt(paths.update, { attempt, version }, platform);
    } catch (error) {
      rmSync(folder, { force: true, recursive: true });
      rmSync(into, { force: true, recursive: true });
      return {
        detail: `The Agent could not stage the binaries (${errorCodeText(error)}).`,
        kind: 'refused',
        reason: 'staging_failed',
      };
    }
    clearStaged(name);
    staged = { attempt, binaries, folder: into, version };
    return undefined;
  };

  // Puts the CLI alone in place, then completes or discards the attempt and reports.
  const placeCliAlone = async (set: StagedSet, ownBinary: string): Promise<void> => {
    const cli = cliBeside(ownBinary);
    try {
      await placeFile(join(set.folder, 'cli'), cli, platform);
    } catch (error) {
      options.warn(
        `The Agent could not put the CLI in place at ${cli}: ${error instanceof Error ? error.message : String(error)}.`,
      );
    }
    // The version this read gave, which a check-in's read that started later may not yet have set.
    const versions = { ...options.versions(), cli: await options.refreshCliVersion() };
    const { expected } = readUpdateRecord(paths.update);
    if (expected !== undefined) {
      if (agentAt(versions, expected.version) && cliAt(versions, expected.version)) {
        completeAttempt(paths.update, expected.attempt, platform);
      } else {
        discardExpected(paths.update, platform);
      }
    }
    clearStaged();
    staged = undefined;
    phase = 'idle';
    options.reportNow();
  };

  const refused = (refusal: Refusal): UpdateCallAnswer => ({
    body: { detail: refusal.detail, instance, outcome: 'refused', reason: refusal.reason },
    status: 422,
  });

  // What the checks read of the Agent, and the change step 6 makes.
  const gateFor = (senderVersion: string, underWay: () => boolean): CallGate => ({
    discardOtherVersion: (version) => {
      const { expected } = readUpdateRecord(paths.update);
      if (
        (expected !== undefined && expected.version !== version) ||
        (staged !== undefined && staged.version !== version)
      ) {
        discard();
      }
    },
    incoming: paths.incoming,
    senderVersion,
    target: options.ownBinary === undefined ? undefined : options.target,
    underWay,
    versions: options.versions,
  });

  // Answers what reading or downloading a call found: refused, current, or staged and accepted.
  const settle = async (reading: CallReading): Promise<UpdateCallAnswer> => {
    if (reading.kind === 'refused') {
      return refused(reading);
    }
    const { attempt, version } = reading.manifest;
    // The phase may have moved on while the body was read or the binaries downloaded.
    if (phase === 'placing') {
      if (reading.kind === 'staged') {
        rmSync(reading.folder, { force: true, recursive: true });
      }
      return refused(
        refuse(
          'update_under_way',
          'The Agent is putting a set in place or restarting; call again within the step.',
        ),
      );
    }
    if (reading.kind === 'current') {
      discard();
      completeAttempt(paths.update, attempt, platform);
      options.reportNow();
      return { body: { attempt, instance, outcome: 'current', version }, status: 200 };
    }
    const refusal = stage(reading.folder, attempt, version, reading.staged);
    if (refusal !== undefined) {
      return refused(refusal);
    }
    if (phase === 'idle') {
      if (reading.staged.includes('agent')) {
        phase = 'stopping';
        options.restart();
      } else {
        phase = 'placing';
        placingAlone = placeCliAlone(staged!, options.ownBinary!);
      }
    }
    return {
      body: { attempt, instance, outcome: 'accepted', staged: [...reading.staged], version },
      status: 202,
    };
  };

  // Whether a connection call is downloading or staging, so another is `update_under_way`.
  let downloading = false;

  return {
    call: async (request, senderVersion) =>
      settle(
        await readUpdateCall(
          request,
          gateFor(senderVersion, () => phase === 'placing'),
        ),
      ),
    connectionCall: async (body, senderVersion, signal) => {
      const checked = checkConnectionCall(
        body,
        gateFor(senderVersion, () => phase === 'placing' || downloading),
      );
      if (checked.kind !== 'download') {
        return settle(checked);
      }
      if (options.download === undefined) {
        return refused(
          refuse('download_failed', 'This Agent has no Hub to download the binaries from.'),
        );
      }
      downloading = true;
      try {
        return await settle(
          await downloadSet(checked, {
            download: options.download,
            incoming: paths.incoming,
            signal,
          }),
        );
      } finally {
        downloading = false;
      }
    },
    idle: async () => {
      await placingAlone;
    },
    placeForRestart: async () => {
      phase = 'placing';
      const set = staged;
      const own = options.ownBinary;
      if (set === undefined || own === undefined) {
        return;
      }
      for (const name of placingOrder.filter((each) => set.binaries.includes(each))) {
        const target = targetOf(name, own);
        try {
          // oxlint-disable-next-line eslint/no-await-in-loop -- one binary at a time, in order.
          await placeFile(join(set.folder, name), target, platform);
        } catch (error) {
          options.warn(
            `The Agent could not put ${name === 'agent' ? 'its own binary' : 'the CLI'} in place at ${target}: ${error instanceof Error ? error.message : String(error)}.`,
          );
          return;
        }
      }
    },
  };
}
