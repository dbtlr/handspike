import { constants, lstatSync } from 'node:fs';
import fs from 'node:fs/promises';
import { join, relative, sep } from 'node:path';

import { InvalidFleetFileError } from './repo.js';

// The Fleet configuration repository is a folder on the machine handspike runs on, not a machine
// capture reads, so its readers use `node:fs`. Capture reads through an executor (`capture/files`).

/** Inspect each component as the walk reaches it, including dangling and otherwise skipped links. */
export function sourceInfo(repo: string, path: string) {
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (info?.isSymbolicLink()) {
    throw new InvalidFleetFileError(relative(repo, path), [
      'symbolic link in a source path. Declare a Node link in files.yaml instead',
    ]);
  }
  return info;
}

/** A copy may be read well after composition. Check its parents again and read one open file. */
export async function readSource(repo: string, path: string) {
  const parts = relative(repo, path).split(sep);
  let at = repo;
  for (const part of parts.slice(0, -1)) {
    at = join(at, part);
    sourceInfo(repo, at);
  }
  const expected = sourceInfo(repo, path);
  if (!expected?.isFile()) {
    throw new InvalidFleetFileError(relative(repo, path), ['expected a regular file']);
  }
  const file = await fs.open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const info = await file.stat();
    if (info.dev !== expected.dev || info.ino !== expected.ino) {
      throw new InvalidFleetFileError(relative(repo, path), ['source changed while opening it']);
    }
    return { bytes: await file.readFile(), mode: info.mode };
  } finally {
    await file.close();
  }
}
