import { existsSync, lstatSync, statSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';

import { EX_DATAERR, FatalError } from '@loomcli/core';
import { isNode, isScalar, parseDocument, visit } from 'yaml';

import { hostSchema } from './schema.js';
import type { Host } from './schema.js';

export class InvalidFleetFileError extends FatalError {
  static override readonly code = 'invalid-fleet-file';
  static override readonly exitCode = EX_DATAERR;

  /** The file, with the place in it where one is known. */
  readonly file: string;
  readonly problem: string;

  constructor(file: string, problems: readonly string[]) {
    const problem = problems.join('; ');
    super(`${file} is invalid: ${problem}. Fix the file and run handspike again.`);
    this.name = 'InvalidFleetFileError';
    this.file = file;
    this.problem = problem;
  }
}

export class HostNotFoundError extends FatalError {
  static override readonly code = 'host-not-found';
  static override readonly exitCode = EX_DATAERR;

  constructor(name: string, known: readonly string[]) {
    const choices =
      known.length === 0 ? 'The fleet has no hosts yet.' : `Known hosts: ${known.join(', ')}.`;
    super(`No host named "${name}". ${choices} Declare it in fleet/hosts/${name}.yaml.`);
    this.name = 'HostNotFoundError';
  }
}

/** A repository is any directory holding a `fleet/hosts` folder. */
export function isRepo(dir: string): boolean {
  try {
    return statSync(join(dir, 'fleet', 'hosts')).isDirectory();
  } catch {
    return false;
  }
}

const yamlTag = 'tag:yaml.org,2002:';

/**
 * The tags that can lose a value, each with what to write in its place. The values of most are
 * neither a map, a list nor a scalar that JSON has, so the layers would merge them into an empty or
 * a different value. The YAML reader drops the tag of an entry directly in `!!pairs`, so nothing
 * could tell that such an entry had one of the others.
 */
const lossyTags = new Map([
  ['omap', 'Write an ordinary map'],
  ['set', 'Write a list'],
  ['binary', 'Write quoted text'],
  ['timestamp', 'Write quoted text'],
  ['merge', 'Remove the tag'],
  ['pairs', 'Write each entry x that is not a map as {x: null}, then remove the tag'],
]);

// Keys stay the text the file holds. Read as numbers, `01` and `'1'` would be one name, and the
// second declaration would replace the first. An unresolved YAML tag would otherwise be dropped,
// turning e.g. "!apply apply" into "apply".
export function parseFleetYaml(text: string): unknown {
  const document = parseDocument(text, { stringKeys: true });
  const problem = document.errors[0] ?? document.warnings[0];
  if (problem) {
    throw new Error(
      `${problem.message}${problem.code === 'TAG_RESOLVE_FAILED' ? ' Quote list items that start with !.' : ''}`,
    );
  }
  // The same text has other values in YAML 1.1: a plain date is no text there, `yes` is `true`, and
  // `<<` merges a map.
  if (document.directives?.yaml.version === '1.1') {
    throw new Error(
      'the line %YAML 1.1 is refused, because YAML 1.1 reads values such as dates and yes differently and merges the map that a << key names. Remove the line, write out the entries each << key merged, then check the other values.',
    );
  }
  // `stringKeys` refuses a tag on any other key, but the YAML reader does not check an empty one.
  visit(document, {
    Node(position, { tag }) {
      const name = tag?.startsWith(yamlTag) ? tag.slice(yamlTag.length) : undefined;
      const instead = position === 'key' ? undefined : lossyTags.get(name ?? '');
      if (instead !== undefined) {
        throw new Error(
          `the tag !!${name} is refused, because its value could be lost. ${instead}.`,
        );
      }
    },
    Pair(_, { key }) {
      if (isNode(key) && key.tag !== undefined && key.tag !== 'tag:yaml.org,2002:str') {
        throw new Error('All keys must be strings. Remove the tag from the empty key.');
      }
    },
  });
  // An empty document contributes nothing. An explicit YAML null still needs validation.
  const root = document.contents;
  if (root === null || (isScalar(root) && root.value === null && root.source === '')) {
    return undefined;
  }
  return document.toJS();
}

function rejectRole(path: string): never {
  throw new InvalidFleetFileError(path, [
    'replace roles with tags, keeping existing tags. Move layers/role-<name> to layers/tag-<name>, retire fleet/roles declarations and resolve conflicting tag values at Node scope',
  ]);
}

/** Even an unselected role must not silently drop out of the configuration. */
export async function rejectRoles(repo: string) {
  for (const folder of ['fleet/roles', 'layers']) {
    const path = join(repo, folder);
    const info = lstatSync(path, { throwIfNoEntry: false });
    if (folder === 'fleet/roles' && info?.isSymbolicLink()) {
      rejectRole(folder);
    }
    if (info?.isDirectory()) {
      const old = (await readdir(path)).find((name) =>
        folder === 'layers' ? name.startsWith('role-') : name.endsWith('.yaml'),
      );
      if (old !== undefined) {
        rejectRole(join(folder, old));
      }
    }
  }
}

export type Fleet = {
  repo: string;
  hosts: Host[];
};

async function readHost(repo: string, name: string): Promise<Host> {
  const path = join(repo, 'fleet', 'hosts', `${name}.yaml`);
  const shown = relative(repo, path);
  let raw: unknown;
  try {
    raw = parseFleetYaml(await readFile(path, 'utf8'));
  } catch (error) {
    throw new InvalidFleetFileError(shown, [
      error instanceof Error ? error.message : 'not valid YAML',
    ]);
  }
  if (raw !== null && typeof raw === 'object' && Object.hasOwn(raw, 'roles')) {
    rejectRole(shown);
  }
  const parsed = hostSchema.safeParse(raw);
  if (!parsed.success) {
    throw new InvalidFleetFileError(
      shown,
      parsed.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`),
    );
  }
  if (parsed.data.name !== name) {
    throw new InvalidFleetFileError(shown, [
      `name is "${parsed.data.name}" but the file is named "${name}"`,
    ]);
  }
  return parsed.data;
}

/**
 * Reads every Node's file and checks that its name matches, in order of name. A file it refuses
 * does not hide the others: `errors` holds each one, by the name its file gives the Node.
 */
export async function readHosts(
  repo: string,
): Promise<{ hosts: Host[]; errors: { name: string; error: Error }[] }> {
  const dir = join(repo, 'fleet', 'hosts');
  const names = existsSync(dir)
    ? (await readdir(dir))
        .filter((file) => file.endsWith('.yaml'))
        .toSorted()
        .map((file) => file.slice(0, -'.yaml'.length))
    : [];
  const read = await Promise.allSettled(names.map(async (name) => readHost(repo, name)));
  return {
    errors: read.flatMap((each, index) =>
      each.status === 'rejected' ? [{ error: each.reason as Error, name: names[index]! }] : [],
    ),
    hosts: read.flatMap((each) => (each.status === 'fulfilled' ? [each.value] : [])),
  };
}

/** Read every Node, or throw what is wrong with the first file that holds none. */
export async function loadFleet(repo: string): Promise<Fleet> {
  await rejectRoles(repo);
  const { errors, hosts } = await readHosts(repo);
  const [first] = errors;
  if (first !== undefined) {
    throw first.error;
  }
  return { repo, hosts };
}

export function findHost(fleet: Fleet, name: string): Host {
  const host = fleet.hosts.find((h) => h.name === name);
  if (host === undefined) {
    throw new HostNotFoundError(
      name,
      fleet.hosts.map((h) => h.name),
    );
  }
  return host;
}
