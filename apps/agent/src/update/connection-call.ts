import { rm } from 'node:fs/promises';
import { join } from 'node:path';

import type { BinaryName, UpdateManifest } from '@handspike/api/update.js';

import type { BinaryDownload } from './download.js';
import { checkManifest, makeCallFolder, notAtVersion, parseManifest, refuse } from './read-call.js';
import type { CallGate, CallReading, Refusal } from './read-call.js';

// The update call of the Agent connection (ADR-0054): its body is the manifest of ADR-0041 alone,
// and the Agent downloads each binary it would stage from the Hub. The checks run in ADR-0041's
// order from the manifest on, with the version the connection's `hello` named standing for the
// header's, through the same `checkManifest` the multipart path uses. Checking is synchronous and
// downloading is not, so the Updater can hold one call's download at a time.

/** What the checks found before any download: a refusal, `current`, or the binaries to download. */
export type ConnectionCheck =
  | Refusal
  | { readonly kind: 'current'; readonly manifest: UpdateManifest }
  | {
      readonly kind: 'download';
      readonly manifest: UpdateManifest;
      readonly staged: readonly BinaryName[];
    };

/**
 * Checks the call's `body` as the manifest, steps 3 to 8, and `not_at_version`. A body that does
 * not fit the manifest's schema is `malformed`. Downloads and writes nothing.
 */
export function checkConnectionCall(body: unknown, gate: CallGate): ConnectionCheck {
  const manifest = parseManifest(body);
  if (manifest.kind === 'refused') {
    return manifest;
  }
  const checked = checkManifest(manifest.value, gate);
  if (checked.kind !== 'differs') {
    return checked;
  }
  // A binary the call cannot stage makes it `not_at_version`, so nothing is downloaded for it.
  if (checked.missing !== undefined) {
    return notAtVersion(checked.missing, manifest.value.version);
  }
  return { kind: 'download', manifest: manifest.value, staged: checked.staged };
}

/**
 * Downloads each binary of `checked.staged`, one after the other, into a new folder of `incoming`
 * named for its program, and checks it (step 9). Gives the folder to stage, or the first refusal.
 * When `signal` aborts, it stops the download under way and refuses `download_failed`. On a refusal
 * it removes the folder and every partial file in it.
 */
export async function downloadSet(
  checked: Extract<ConnectionCheck, { kind: 'download' }>,
  {
    download,
    incoming,
    signal,
  }: {
    readonly download: BinaryDownload;
    readonly incoming: string;
    readonly signal: AbortSignal;
  },
): Promise<CallReading> {
  const { manifest, staged } = checked;
  const made = await makeCallFolder(incoming, staged[0]!);
  if (made.kind === 'refused') {
    return made;
  }
  const { folder } = made;
  let refusal: Refusal | undefined;
  for (const program of staged) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- one download at a time, in order.
    refusal = await download({
      declared: manifest.binaries[program]!,
      file: join(folder, program),
      program,
      signal,
      target: manifest.target,
    });
    if (refusal !== undefined) {
      break;
    }
  }
  // A call given up after its last download stages nothing either.
  if (refusal === undefined && signal.aborted) {
    refusal = refuse(
      'download_failed',
      'The Agent gave up the call, since the connection it came on closed.',
    );
  }
  if (refusal !== undefined) {
    await rm(folder, { force: true, recursive: true });
    return refusal;
  }
  return { folder, kind: 'staged', manifest, staged };
}
