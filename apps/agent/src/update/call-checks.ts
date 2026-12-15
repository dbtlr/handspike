import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { join } from 'node:path';

import { binaryNames, updateManifestSchema } from '@handspike/api/update.js';
import type { BinaryName, UpdateManifest, UpdateRefusalReason } from '@handspike/api/update.js';

import { errorCodeText } from '../state/file-system.js';
import type { InstalledVersions } from '../state/update-record.js';

// The checks of the update call (ADR-0041, ADR-0054) in ADR-0041's fixed order from the manifest
// on: the manifest's schema (step 3), then steps 4 to 8. The Hub's version and credential were
// checked at the Agent connection's `hello`. The update call of the connection
// (`./connection-call.ts`) runs them, then downloads and checks the binaries (step 9). The state
// the checks read and the one change a call makes before it is accepted (step 6) come through
// `CallGate`, so nothing here writes but a call's own folder in `incoming/`.

/** A refusal: the reason code and one sentence naming the binary or field, never a credential. */
export type Refusal = {
  readonly kind: 'refused';
  readonly reason: UpdateRefusalReason;
  readonly detail: string;
};

/** What a call came to: a refusal, `current`, or a set written into `folder` to stage. */
export type CallReading =
  | Refusal
  | { readonly kind: 'current'; readonly manifest: UpdateManifest }
  | {
      readonly kind: 'staged';
      readonly manifest: UpdateManifest;
      /** The binaries whose program is not at the version, each written to `folder` by its name. */
      readonly staged: readonly BinaryName[];
      /** The call's own folder in `incoming/`, which the caller moves or removes. */
      readonly folder: string;
    };

/** What the checks read of the Agent, and the change step 6 makes. */
export type CallGate = {
  /** The version the Hub's `hello` named on the connection the call came on. */
  readonly senderVersion: string;
  /** Step 5: whether the Agent is putting a set in place or restarting. */
  readonly underWay: () => boolean;
  /** Step 6: discards a set staged for a version other than `version`, with its attempt. */
  readonly discardOtherVersion: (version: string) => void;
  /** The versions that decide what is at the call's version. */
  readonly versions: () => InstalledVersions;
  /** The Agent's own build target, or `undefined` when it was not built for a release target. */
  readonly target: string | undefined;
  /** Where each call writes the binaries it carries, in a subfolder of its own. */
  readonly incoming: string;
};

/** A refusal for `reason`, with `detail`, one sentence that names no value sent. */
export const refuse = (reason: UpdateRefusalReason, detail: string): Refusal => ({
  detail,
  kind: 'refused',
  reason,
});

/** Whether the Agent is at `version`: both the running Agent and its installed binary are. */
export const agentAt = (versions: InstalledVersions, version: string): boolean =>
  versions.running === version && versions.installedAgent === version;

/** Whether the CLI is at `version`: the installed CLI is. */
export const cliAt = (versions: InstalledVersions, version: string): boolean =>
  versions.cli === version;

const programName: Record<BinaryName, string> = { agent: 'the Agent', cli: 'the CLI' };

/** What steps 4 to 8 found of a manifest: a refusal, `current`, or the binaries to stage. */
export type ManifestCheck =
  | Refusal
  | { readonly kind: 'current'; readonly manifest: UpdateManifest }
  | {
      readonly kind: 'differs';
      /** The binaries whose program is not at the version, in `binaryNames` order. */
      readonly staged: readonly BinaryName[];
      /** The first of them the manifest omits, which makes the call `not_at_version`. */
      readonly missing: BinaryName | undefined;
    };

/**
 * Checks a manifest that parsed, in ADR-0041's order, steps 4 to 8: `version_mismatch`,
 * `update_under_way`, then the one change a call makes before it is accepted (step 6), `current`,
 * and `wrong_platform`. Says which binaries would be staged; the caller checks them (step 9).
 */
export function checkManifest(value: UpdateManifest, gate: CallGate): ManifestCheck {
  // Step 4.
  if (value.version !== gate.senderVersion) {
    return refuse(
      'version_mismatch',
      `The manifest's version ${value.version} is not the version ${gate.senderVersion} the Hub's hello names.`,
    );
  }
  // Step 5.
  if (gate.underWay()) {
    return refuse(
      'update_under_way',
      'The Agent is putting a set in place or restarting; call again within the step.',
    );
  }
  // Step 6: the only change a call makes before it is accepted.
  gate.discardOtherVersion(value.version);
  // Step 7: a Node at the version is `current`, whatever its target and binaries.
  const versions = gate.versions();
  const differs: Record<BinaryName, boolean> = {
    agent: !agentAt(versions, value.version),
    cli: !cliAt(versions, value.version),
  };
  if (!differs.agent && !differs.cli) {
    return { kind: 'current', manifest: value };
  }
  // Step 8.
  if (gate.target === undefined) {
    return refuse('wrong_platform', 'This Agent was not built for a release target.');
  }
  if (value.target !== gate.target) {
    return refuse(
      'wrong_platform',
      `The binaries are built for ${value.target}, and this Agent for ${gate.target}.`,
    );
  }
  const staged = binaryNames.filter((name) => differs[name]);
  return {
    kind: 'differs',
    missing: staged.find((name) => value.binaries[name] === undefined),
    staged,
  };
}

/** The refusal of a manifest that omits `omitted`, whose program is not at `version`. */
export function notAtVersion(omitted: BinaryName, version: string): Refusal {
  return refuse(
    'not_at_version',
    `The manifest omits the ${omitted} binary, and ${programName[omitted]} is not at version ${version}.`,
  );
}

/**
 * Makes a new folder of `incoming` for one call's binaries, or refuses `staging_failed`, naming
 * `first`, the first binary the call would write.
 */
export async function makeCallFolder(
  incoming: string,
  first: BinaryName,
): Promise<Refusal | { readonly kind: 'folder'; readonly folder: string }> {
  const folder = join(incoming, randomUUID());
  try {
    await mkdir(folder, { mode: 0o700 });
  } catch (error) {
    return stagingFailed(first, error);
  }
  return { folder, kind: 'folder' };
}

/**
 * Reads `json` as the manifest (step 3), or refuses it `malformed` with a sentence naming the field
 * at fault and no value.
 */
export function parseManifest(
  json: unknown,
): Refusal | { readonly kind: 'manifest'; readonly value: UpdateManifest } {
  const parsed = updateManifestSchema.safeParse(json);
  if (!parsed.success) {
    const [issue] = parsed.error.issues;
    const field =
      issue === undefined || issue.path.length === 0 ? 'manifest' : issue.path.join('.');
    return refuse(
      'malformed',
      `The manifest's ${field} does not parse: ${issue?.message ?? 'invalid'}.`,
    );
  }
  return { kind: 'manifest', value: parsed.data };
}

/** Writes all of `chunk` to `file`, continuing a short write where it stopped. */
export async function writeWhole(file: FileHandle, chunk: Uint8Array): Promise<void> {
  let written = 0;
  while (written < chunk.length) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- a short write continues where it stopped.
    const { bytesWritten } = await file.write(chunk, written, chunk.length - written);
    written += bytesWritten;
  }
}

/** The refusal of a binary the Agent could not write where it stages it. */
export function stagingFailed(name: BinaryName, error: unknown): Refusal {
  return refuse(
    'staging_failed',
    `The Agent could not write the ${name} binary to stage it (${errorCodeText(error)}).`,
  );
}
