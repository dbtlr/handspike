import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, rm } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { join } from 'node:path';

import {
  binaryNames,
  framingAllowance,
  manifestPartLimit,
  updateManifestSchema,
  updateParts,
} from '@handspike/api/update.js';
import type { BinaryName, UpdateManifest, UpdateRefusalReason } from '@handspike/api/update.js';

import { errorCodeText } from '../state/file-system.js';
import type { InstalledVersions } from '../state/update-record.js';
import { boundaryOf, MultipartFramingError, MultipartReader } from './multipart.js';

// Reads the update call's body as it arrives and checks it in ADR-0041's fixed order, steps 3 to 9.
// Steps 1 and 2, the `Handspike-Version` header and the credential, are the route's middleware.
// Steps 4 to 8 and the manifest's schema are shared with the update call of the Agent connection
// (`./connection-call.ts`), which downloads the binaries instead of reading them from a body.
// The state the checks read and the one change a call makes before it is accepted (step 6) come
// through `CallGate`, so this module writes only the call's own folder in `incoming/`.

/** A refusal: the reason code and one sentence naming the binary or field, never a credential. */
export type Refusal = {
  readonly kind: 'refused';
  readonly reason: UpdateRefusalReason;
  readonly detail: string;
};

/** What reading a call found: a refusal, `current`, or a set written into `folder` to stage. */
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
  /** The version the request's `Handspike-Version` header names. */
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

/**
 * Reads and checks the update call `request` in ADR-0041's order, steps 3 to 9, reading at most
 * `manifestPartLimit` for the manifest, each binary's declared size for its part, and
 * `framingAllowance` for the framing. Writes the binaries to stage, and only those, into a new
 * folder of `gate.incoming` as their bytes come; on a refusal or `current` it removes that folder
 * again. Stops reading the body once it has an answer.
 */
export async function readUpdateCall(request: Request, gate: CallGate): Promise<CallReading> {
  const boundary = boundaryOf(request.headers.get('content-type') ?? undefined);
  if (boundary === undefined || request.body === null) {
    return refuse('malformed', 'The body is not multipart/form-data with a boundary.');
  }
  const reader = new MultipartReader(request.body, boundary, framingAllowance);
  const call = { folder: undefined as string | undefined };
  let reading: CallReading | undefined;
  try {
    reading = await readCall(reader, gate, call);
    return reading;
  } catch (error) {
    if (error instanceof MultipartFramingError) {
      reading = refuse('malformed', `The body cannot be read: ${error.message}`);
      return reading;
    }
    throw error;
  } finally {
    await reader.cancel();
    if (call.folder !== undefined && reading?.kind !== 'staged') {
      await rm(call.folder, { force: true, recursive: true });
    }
  }
}

async function readCall(
  reader: MultipartReader,
  gate: CallGate,
  call: { folder: string | undefined },
): Promise<CallReading> {
  // Step 3: the manifest, the body's first part.
  const manifest = await readManifest(reader);
  if (manifest.kind === 'refused') {
    return manifest;
  }
  const { value } = manifest;
  const checked = checkManifest(value, gate);
  if (checked.kind === 'refused') {
    return checked;
  }
  // Step 7: the binary parts are still read to the end, within their bounds, and discarded
  // unchecked.
  if (checked.kind === 'current') {
    const read = await readBinaries(reader, value, { kind: 'discard' });
    return read ?? checked;
  }
  // Step 9: a binary omitted whose program is not at the version is `not_at_version` once the body
  // checks out; until then nothing is written, so nothing can fail to stage first.
  const { missing } = checked;
  const staged = missing === undefined ? checked.staged : [];
  let folder: string | undefined;
  if (staged.length > 0) {
    const made = await makeCallFolder(gate.incoming, staged[0]!);
    if (made.kind === 'refused') {
      return made;
    }
    folder = made.folder;
    call.folder = folder;
  }
  const read = await readBinaries(reader, value, { folder, kind: 'check', staged });
  if (read !== undefined) {
    return read;
  }
  if (missing !== undefined) {
    return notAtVersion(missing, value.version);
  }
  return { folder: folder!, kind: 'staged', manifest: value, staged };
}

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
      `The manifest's version ${value.version} is not the version ${gate.senderVersion} the Handspike-Version header names.`,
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

// Reads the first part as the manifest, within `manifestPartLimit`.
async function readManifest(
  reader: MultipartReader,
): Promise<Refusal | { readonly kind: 'manifest'; readonly value: UpdateManifest }> {
  const head = await reader.nextPart();
  if (head?.name !== updateParts.manifest) {
    return refuse('malformed', 'The body’s first part is not the manifest.');
  }
  const chunks: Uint8Array[] = [];
  const read = await reader.readBody(manifestPartLimit, (chunk) => {
    chunks.push(Uint8Array.from(chunk));
  });
  if (read.overflow) {
    return refuse('malformed', `The manifest is longer than ${manifestPartLimit} bytes.`);
  }
  let json: unknown;
  try {
    json = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
  } catch {
    return refuse('malformed', 'The manifest is not JSON in UTF-8.');
  }
  return parseManifest(json);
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

// How `readBinaries` takes each binary part: unchecked and dropped under `current`, or checked
// against its size and hash, and written into `folder` when its program is in `staged`.
type BinaryMode =
  | { readonly kind: 'discard' }
  | {
      readonly kind: 'check';
      readonly folder: string | undefined;
      readonly staged: readonly BinaryName[];
    };

// Reads every part after the manifest to the close, each binary part within its declared size.
// Gives the first refusal, or `undefined` when every part checks out and every listed binary came.
async function readBinaries(
  reader: MultipartReader,
  manifest: UpdateManifest,
  mode: BinaryMode,
): Promise<Refusal | undefined> {
  const seen = new Set<BinaryName>();
  // oxlint-disable-next-line eslint/no-await-in-loop -- parts are read in order.
  for (let head = await reader.nextPart(); head !== undefined; head = await reader.nextPart()) {
    const { name } = head;
    if (name === updateParts.manifest) {
      return refuse('malformed', 'The manifest part is repeated.');
    }
    if (name !== updateParts.agent && name !== updateParts.cli) {
      return refuse('malformed', 'A part is named neither manifest, agent, nor cli.');
    }
    if (seen.has(name)) {
      return refuse('malformed', `The ${name} part is repeated.`);
    }
    if (!head.filename) {
      return refuse('malformed', `The ${name} part has no filename.`);
    }
    const declared = manifest.binaries[name];
    if (declared === undefined) {
      return refuse('malformed', `The ${name} part is not listed in the manifest.`);
    }
    seen.add(name);
    // oxlint-disable-next-line eslint/no-await-in-loop -- parts are read in order.
    const refusal = await readBinary(reader, name, declared, mode);
    if (refusal !== undefined) {
      return refusal;
    }
  }
  const absent = binaryNames.find(
    (name) => manifest.binaries[name] !== undefined && !seen.has(name),
  );
  return absent === undefined
    ? undefined
    : refuse('malformed', `The manifest lists the ${absent} binary, and no ${absent} part came.`);
}

// Reads one binary part as `mode` says.
async function readBinary(
  reader: MultipartReader,
  name: BinaryName,
  declared: { readonly sha256: string; readonly size: number },
  mode: BinaryMode,
): Promise<Refusal | undefined> {
  if (mode.kind === 'discard') {
    const read = await reader.readBody(declared.size, () => {});
    return read.overflow
      ? refuse('malformed', `The ${name} part is longer than its declared size.`)
      : undefined;
  }
  const mismatch = refuse(
    'hash_mismatch',
    `The ${name} binary does not match its size or SHA-256.`,
  );
  const hash = createHash('sha256');
  const writing = mode.folder !== undefined && mode.staged.includes(name);
  let file: FileHandle | undefined;
  // A write that fails ends the read: the call is `staging_failed`.
  let failed: unknown;
  try {
    if (writing) {
      try {
        file = await open(join(mode.folder, name), 'wx', 0o600);
      } catch (error) {
        return stagingFailed(name, error);
      }
    }
    const read = await reader.readBody(declared.size, async (chunk) => {
      hash.update(chunk);
      if (file !== undefined && failed === undefined) {
        try {
          await writeWhole(file, chunk);
        } catch (error) {
          failed = error;
          throw error;
        }
      }
    });
    if (read.overflow || read.length !== declared.size || hash.digest('hex') !== declared.sha256) {
      return mismatch;
    }
    return undefined;
  } catch (error) {
    if (failed !== undefined) {
      return stagingFailed(name, failed);
    }
    throw error;
  } finally {
    await file?.close();
  }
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
