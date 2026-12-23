import { z } from 'zod';

import { sha256 } from '../capture/files.js';
import { resolvePath } from '../executor/executor.js';
import type { Drift, Formula } from '../formula/formula.js';
import { fileState, readOwnedFile } from './files.js';

/** Home-relative target, the build to copy from (on the Node, so local only), its hash, and the mode. */
const binaryInputs = z.strictObject({
  path: z.string().startsWith('~/'),
  source: z.string().startsWith('/'),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  mode: z.number().int().min(0).max(0o777),
});

export type BinaryInputs = z.infer<typeof binaryInputs>;
export type BinaryFound = { exists: false } | { exists: true; sha256: string; mode: number };

/** The recorded form of the binary: the target, its hash, and its mode, never the build. */
const binaryRecorded = binaryInputs.omit({ source: true });

const holds = (inputs: BinaryInputs, found: BinaryFound): boolean =>
  found.exists && found.sha256 === inputs.sha256 && found.mode === inputs.mode;

/**
 * handspike's own compiled binary, copied from a build on the Node. A source that is missing or
 * is not the build the plan saw, and anything but a file at the target, is a shape it does not
 * know: it fails, untouched. The copy is a guarded change of the binary the probe found, so a
 * failure leaves the old binary or the new one whole, and a build put there meanwhile is never
 * overwritten.
 */
export const handspikeBinary: Formula<BinaryInputs, BinaryFound> = {
  name: 'handspike.binary',
  version: 2,
  privilege: 'user',
  inputs: binaryInputs,
  subject: (inputs) => inputs.path,
  describe: (inputs) => `install ${inputs.path}`,
  async probe(ctx, inputs) {
    const path = resolvePath(ctx.executor, inputs.path);
    const read = await readOwnedFile(ctx.executor, path);
    if (read.kind === 'not-file') {
      const { info } = read;
      return {
        known: false,
        reason: `${inputs.path} is not a file${info.type === 'other' ? '' : `: it is a ${info.type}`}`,
        findings: { path: inputs.path, type: info.type, linkTarget: info.linkTarget },
      };
    }
    // The target is read first: a state already reached holds even when the build is gone.
    const found: BinaryFound =
      read.kind === 'file' && read.sha256 !== null
        ? { exists: true, sha256: read.sha256, mode: read.mode }
        : { exists: false };
    if (holds(inputs, found)) {
      return { known: true, found };
    }
    // A change is needed, so the build it would copy must be the one the plan saw.
    const built = await ctx.executor.readFile(inputs.source);
    if (built === null) {
      return {
        known: false,
        reason: `no build at ${inputs.source}; build handspike, then run handspike plan again`,
        findings: { source: inputs.source, exists: false },
      };
    }
    const builtHash = sha256(built);
    if (builtHash !== inputs.sha256) {
      return {
        known: false,
        reason: `the build changed since the plan; run handspike plan again`,
        findings: { source: inputs.source, sha256: builtHash, planSaw: inputs.sha256 },
      };
    }
    return { known: true, found };
  },
  check: holds,
  // Only the target is read again: the build it was copied from may be gone, and that is not drift.
  drift: {
    recorded: binaryRecorded,
    record: (inputs) => ({ path: inputs.path, sha256: inputs.sha256, mode: inputs.mode }),
    probe: (ctx, recorded) =>
      fileState(ctx.executor, resolvePath(ctx.executor, recorded.path), recorded.path),
    holds: (recorded, found) =>
      found.exists && found.sha256 === recorded.sha256 && found.mode === recorded.mode,
  } satisfies Drift<BinaryInputs, BinaryFound, z.infer<typeof binaryRecorded>>,
  async apply(ctx, inputs, found) {
    const built = await ctx.executor.readFile(inputs.source);
    if (built === null || sha256(built) !== inputs.sha256) {
      return { ok: false, detail: 'the build changed while it was being installed' };
    }
    // The build that is there is kept: it is what a bad new build is rolled back to.
    const backup = await ctx.changeWithBackup(
      inputs.path,
      found.exists ? { sha256: found.sha256, mode: found.mode } : null,
      { content: built, mode: inputs.mode },
    );
    return {
      ok: true,
      detail: `copied ${built.length} bytes${backup === null ? '' : `; backup in ${backup}`}`,
    };
  },
};
