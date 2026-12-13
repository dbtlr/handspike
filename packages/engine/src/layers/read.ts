import { relative } from 'node:path';

import { readSource } from '../fleet/disk.js';
import { InvalidFleetFileError, parseFleetYaml } from '../fleet/repo.js';

/** A source must pass the same link checks whether read for planning or for a grant check. */
export async function readDocument<T>(
  repo: string,
  source: string,
  check: (raw: unknown) => T,
): Promise<T> {
  try {
    return check(parseFleetYaml((await readSource(repo, source)).bytes.toString('utf8')));
  } catch (error) {
    if (error instanceof InvalidFleetFileError) {
      throw error;
    }
    throw new InvalidFleetFileError(relative(repo, source), [
      error instanceof Error ? error.message : 'not valid YAML',
    ]);
  }
}
