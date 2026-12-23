import { resolvePath } from '../../executor/executor.js';
import type { Executor } from '../../executor/executor.js';
import { declaredPath } from '../../executor/path.js';
import type { KeptThing } from '../../formula/drift.js';
import { fileRecorded, filesFile, filesLink, linkRecorded } from '../../formulas/files.js';
import { sha256 } from '../files.js';
import type { CapturedFileCheck, CapturedOwnedFile } from '../files.js';
import type { CaptureSource } from '../types.js';

/** The most bytes capture hashes per file. The planner also refuses to write a larger file. */
export const maxFileBytes = 256 * 1024;

/**
 * The most original file bytes hashed per capture, in capture scope order.
 * A file that does not fit leaves the remaining bytes for later files. The Agent separately
 * bounds the serialized result by `maxEntryBytes` when logging it.
 */
export const maxTotalBytes = 512 * 1024;

const isTooLong = (error: unknown): boolean =>
  typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'EFBIG';

/**
 * What is at one declared path, read through the executor, as the formula `files.file` sees it:
 * a link is recorded as a link and a folder as a folder, never followed. A file that is longer
 * than `budget` bytes is recorded with its size and no hash.
 */
async function captureOwned(
  executor: Executor,
  declared: string,
  budget: number,
): Promise<CapturedOwnedFile> {
  const path = resolvePath(executor, declared);
  const info = await executor.stat(path);
  if (info === null) {
    return { path: declared, exists: false };
  }
  if (info.type !== 'file') {
    return {
      path: declared,
      exists: true,
      type: info.type,
      ...(info.linkTarget === null
        ? {}
        : { linkTarget: info.linkTarget, targetHash: sha256(info.linkTarget) }),
    };
  }
  const tooLong = { path: declared, exists: true, size: info.size };
  if (info.size > budget) {
    return tooLong;
  }
  let bytes: Uint8Array | null;
  try {
    bytes = await executor.readFile(path, { maxBytes: budget });
  } catch (error) {
    if (!isTooLong(error)) {
      throw error;
    }
    // The file grew between the stat and the read.
    return { ...tooLong, size: (await executor.stat(path))?.size ?? info.size };
  }
  if (bytes === null) {
    return { path: declared, exists: false };
  }
  return {
    path: declared,
    exists: true,
    size: bytes.length,
    sha256: sha256(bytes),
    mode: info.mode & 0o777,
    executable: (info.mode & 0o111) !== 0,
  };
}

/**
 * The checks the Agent keeps for files and links, declared or not. One it can no longer carry out,
 * such as one of another formula version, is reported by its path alone.
 */
function keptChecks(kept: readonly KeptThing[]): CapturedFileCheck[] {
  return kept.flatMap(({ formula, formulaVersion, recorded, thing }) => {
    const path = thing.slice(formula.length + 1);
    if (formula === filesFile.name) {
      const check = filesFile.version === formulaVersion && fileRecorded.safeParse(recorded).data;
      return [check ? { path, sha256: check.sha256, mode: check.mode } : { path }];
    }
    if (formula === filesLink.name) {
      const check = filesLink.version === formulaVersion && linkRecorded.safeParse(recorded).data;
      return [check ? { path, targetHash: check.targetHash } : { path }];
    }
    return [];
  });
}

/** Records the files and links the Hub names in the capture scope, and the checks the Agent keeps. */
export const files: CaptureSource = {
  id: 'files',
  description: 'Files and symbolic links declared by the Fleet configuration.',
  appliesTo: () => true,
  async capture(ctx) {
    // Declared paths are checked first, so none is read when one is refused.
    const declared = ctx.files.map((path) => declaredPath(path));
    const captured: CapturedOwnedFile[] = [];
    let remaining = maxTotalBytes;
    for (const path of declared) {
      const file = await captureOwned(ctx.executor, path, Math.min(maxFileBytes, remaining));
      if (file.sha256 !== undefined && file.size !== undefined) {
        remaining -= file.size;
      }
      captured.push(file);
    }
    const present = captured.filter((f) => f.exists).length;
    return {
      status: 'captured',
      summary: `${present} of ${captured.length} owned files present`,
      data: { files: captured, ...(ctx.kept && { checks: keptChecks(ctx.kept) }) },
    };
  },
};
