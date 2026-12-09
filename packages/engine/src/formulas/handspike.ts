import { z } from 'zod';

import { sha256 } from '../capture/files.js';
import { resolvePath } from '../executor/executor.js';
import type { Drift, Formula } from '../formula/formula.js';
import { fileState } from './files.js';

/** Home-relative target, the build to copy from (on the Node, so local only), its hash, and the mode. */
const binaryInputs = z.strictObject({
  path: z.string().startsWith('~/'),
  source: z.string().startsWith('/'),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  mode: z.number().int().min(0).max(0o777),
});

export type BinaryInputs = z.infer<typeof binaryInputs>;
export type BinaryFound = { exists: false } | { exists: true; sha256: string; mode: number };

/** The recorded form of the binary (ADR-0032): the target, its hash, and its mode, never the build. */
const binaryRecorded = binaryInputs.omit({ source: true });

const holds = (inputs: BinaryInputs, found: BinaryFound): boolean =>
  found.exists && found.sha256 === inputs.sha256 && found.mode === inputs.mode;

/**
 * handspike's own compiled binary, copied from a build on the Node. A source that is missing or
 * is not the build the plan saw, and anything but a file at the target, is a shape it does not
 * know: it fails, untouched. The copy goes through `writeFile`, which stages beside the target
 * and renames it in, so a failure leaves the old binary whole.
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
    const info = await ctx.executor.stat(path);
    const bytes = info?.type === 'file' ? await ctx.executor.readFile(path) : null;
    if (info !== null && info.type !== 'file') {
      return {
        known: false,
        reason: `${inputs.path} is not a file${info.type === 'other' ? '' : `: it is a ${info.type}`}`,
        findings: { path: inputs.path, type: info.type, linkTarget: info.linkTarget },
      };
    }
    // The target is read first: a state already reached holds even when the build is gone.
    const found: BinaryFound =
      info === null || bytes === null
        ? { exists: false }
        : { exists: true, sha256: sha256(bytes), mode: info.mode };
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
  async apply(ctx, inputs) {
    const built = await ctx.executor.readFile(inputs.source);
    if (built === null || sha256(built) !== inputs.sha256) {
      return { ok: false, detail: 'the build changed while it was being installed' };
    }
    // The build that is there is kept: it is what a bad new build is rolled back to.
    const path = resolvePath(ctx.executor, inputs.path);
    const backup = await ctx.backup(path);
    await ctx.executor.writeFile(path, built, inputs.mode);
    return {
      ok: true,
      detail: `copied ${built.length} bytes${backup === null ? '' : `; backup in ${backup}`}`,
    };
  },
};
