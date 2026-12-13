import { resolvePath } from '../../executor/executor.js';
import type { Executor } from '../../executor/executor.js';
import { declaredPath } from '../../executor/path.js';
import { sha256 } from '../files.js';
import type { CapturedOwnedFile } from '../files.js';
import { redactText } from '../redact.js';
import type { CaptureSource } from '../types.js';

/**
 * The most bytes of one file the source holds; a longer file is recorded with its size only, and
 * the files planner refuses to write one (ADR-0024).
 */
export const maxFileBytes = 256 * 1024;

/**
 * The most bytes of content, as JSON writes each file's redacted text, the source holds across all
 * the files it reads; a file past it is recorded with its size only. The source's whole result is
 * one log entry, which the Agent logs only up to `maxEntryBytes` of `@handspike/api/report.js`,
 * 1 MiB (ADR-0043), so this leaves half of that to the records of the paths. The bound counts
 * content only: a capture scope at the schema's limits, 1024 paths of 1024 characters, holds
 * records that alone pass `maxEntryBytes`, and that capture is logged as failed.
 */
export const maxTotalBytes = 512 * 1024;

const isTooLong = (error: unknown): boolean =>
  typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'EFBIG';

/**
 * What is at one declared path, read through the executor, as the formula `files.file` sees it:
 * a link is recorded as a link and a folder as a folder, never followed. A file that is longer
 * than `budget` bytes is recorded with its size and no content.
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
    content: redactText(new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes)),
    mode: info.mode & 0o777,
    executable: (info.mode & 0o111) !== 0,
  };
}

/** Reads the config files the layers own. Which ones comes from the controller (`ctx.files`). */
export const files: CaptureSource = {
  id: 'files',
  description: 'Files and symbolic links declared by the Fleet configuration.',
  appliesTo: () => true,
  async capture(ctx) {
    // Declared paths are checked first, so none is read when one is refused.
    const declared = ctx.files.map((path) => declaredPath(path));
    const captured: CapturedOwnedFile[] = [];
    let held = 0;
    for (const path of declared) {
      const file = await captureOwned(
        ctx.executor,
        path,
        Math.min(maxFileBytes, maxTotalBytes - held),
      );
      const charge =
        file.content === undefined ? 0 : Buffer.byteLength(JSON.stringify(file.content));
      // A file read whole always has its size.
      if (held + charge > maxTotalBytes && file.size !== undefined) {
        captured.push({ path: file.path, exists: true, size: file.size });
        continue;
      }
      held += charge;
      captured.push(file);
    }
    const present = captured.filter((f) => f.exists).length;
    return {
      status: 'captured',
      summary: `${present} of ${captured.length} owned files present`,
      data: { files: captured },
    };
  },
};
