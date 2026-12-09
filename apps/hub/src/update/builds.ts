import { existsSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

import { buildTargets } from '@handspike/api/update.js';
import type { BinaryName } from '@handspike/api/update.js';

import type { BuildTarget } from '../ssh/connection.js';

// The Hub's builds folder (ADR-0040): the Agent's and the CLI's binaries at the Hub's own version,
// for each build target, which the update call carries and adoption and the reinstall place.
//
//   <builds>/<version>/handspike-agent-<target>
//   <builds>/<version>/handspike-<target>
//
// `<builds>` is `builds` in the Hub's state folder, beside its database, unless `--builds` names
// another. The Hub trusts the folder's version: it never runs a binary to ask it. It records each
// file's SHA-256 and size when it first reads it, and reads it again only once the file's size or
// modification time changes.

/** The builds folder's name in the Hub's state folder, beside the database. */
export const buildsUnderState = 'builds';

/** The builds folder when `--builds` names none: `builds` beside the database. */
export const defaultBuildsFolder = (databasePath: string): string =>
  join(dirname(databasePath), buildsUnderState);

/**
 * The builds folder a command reads: `given`, the `--builds` value, read from the run's working
 * folder when relative, else `defaultBuildsFolder(databasePath)`.
 */
export const buildsFolderFrom = (
  host: Readonly<{ cwd: string }>,
  given: string | undefined,
  databasePath: string,
): string => (given === undefined ? defaultBuildsFolder(databasePath) : resolve(host.cwd, given));

/** A binary's file name in a version's folder: `handspike-agent-<target>` or `handspike-<target>`. */
export const buildName = (program: BinaryName, target: BuildTarget): string =>
  program === 'agent' ? `handspike-agent-${target}` : `handspike-${target}`;

/** Whether `target` names a build target this Hub builds for. */
export const isBuildTarget = (target: string): target is BuildTarget =>
  (buildTargets as readonly string[]).includes(target);

/** A binary in the builds folder, with its SHA-256 and size. */
export type BuildFile = {
  readonly path: string;
  readonly sha256: string;
  readonly size: number;
};

export type Builds = {
  /** The version folder: `<builds>/<version>`. */
  readonly folder: string;
  /** Where the program's binary for `target` is, whether or not it is there. */
  readonly path: (program: BinaryName, target: BuildTarget) => string;
  /** The program's binary for `target` when a file is there, for a caller that cannot wait. */
  readonly present: (program: BinaryName, target: BuildTarget) => string | undefined;
  /**
   * The program's binary for `target`, hashed, or `undefined` when no file is there or `target` is
   * not a build target this Hub knows.
   */
  readonly file: (program: BinaryName, target: string) => Promise<BuildFile | undefined>;
};

/** The SHA-256 of the file at `path`, read as a stream. */
export async function fileSha256(path: string): Promise<string> {
  const hasher = new Bun.CryptoHasher('sha256');
  for await (const chunk of Bun.file(path).stream()) {
    hasher.update(chunk);
  }
  return hasher.digest('hex');
}

/** The builds of `version` in the builds folder `folder`. */
export function hubBuilds(folder: string, version: string): Builds {
  const versionFolder = join(folder, version);
  const held = new Map<string, { size: number; mtimeMs: number; sha256: Promise<string> }>();
  const path = (program: BinaryName, target: BuildTarget): string =>
    join(versionFolder, buildName(program, target));
  return {
    file: async (program, target) => {
      if (!isBuildTarget(target)) {
        return undefined;
      }
      const at = path(program, target);
      let info: Awaited<ReturnType<typeof stat>>;
      try {
        info = await stat(at);
      } catch {
        return undefined;
      }
      if (!info.isFile()) {
        return undefined;
      }
      let known = held.get(at);
      if (known === undefined || known.size !== info.size || known.mtimeMs !== info.mtimeMs) {
        known = { mtimeMs: info.mtimeMs, sha256: fileSha256(at), size: info.size };
        held.set(at, known);
      }
      try {
        return { path: at, sha256: await known.sha256, size: known.size };
      } catch {
        // A file that went while it was read is not there; the next read tries again.
        held.delete(at);
        return undefined;
      }
    },
    folder: versionFolder,
    path,
    present: (program, target) => {
      const at = path(program, target);
      return existsSync(at) ? at : undefined;
    },
  };
}
