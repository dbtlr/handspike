import { existsSync, statSync } from 'node:fs';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';

import { EX_CONFIG, EX_DATAERR, FatalError } from '@loomcli/core';
import { parse, stringify } from 'yaml';
import type { z } from 'zod';

import { hostSchema, roleSchema } from './schema.js';
import type { Host, Role } from './schema.js';

export class RepoNotFoundError extends FatalError {
  static override readonly code = 'repo-not-found';
  static override readonly exitCode = EX_CONFIG;

  constructor(from: string) {
    super(
      `No handspike repository found from ${from}. Run handspike inside the repository, or set --repo or HANDSPIKE_REPO to its path.`,
    );
    this.name = 'RepoNotFoundError';
  }
}

export class InvalidFleetFileError extends FatalError {
  static override readonly code = 'invalid-fleet-file';
  static override readonly exitCode = EX_DATAERR;

  constructor(file: string, problems: readonly string[]) {
    super(`${file} is invalid: ${problems.join('; ')}. Fix the file and run handspike again.`);
    this.name = 'InvalidFleetFileError';
  }
}

export class HostNotFoundError extends FatalError {
  static override readonly code = 'host-not-found';
  static override readonly exitCode = EX_DATAERR;

  constructor(name: string, known: readonly string[]) {
    const choices =
      known.length === 0 ? 'The fleet has no hosts yet.' : `Known hosts: ${known.join(', ')}.`;
    super(`No host named "${name}". ${choices} Run handspike host add to register one.`);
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

/** The repository root: the explicit path when given, else the nearest ancestor of `cwd` that is one. */
export function locateRepo(explicit: string | undefined, cwd: string): string {
  if (explicit !== undefined) {
    const dir = resolve(cwd, explicit);
    if (!isRepo(dir)) {
      throw new RepoNotFoundError(dir);
    }
    return dir;
  }
  for (let dir = cwd; ; dir = dirname(dir)) {
    if (isRepo(dir)) {
      return dir;
    }
    if (dirname(dir) === dir) {
      throw new RepoNotFoundError(cwd);
    }
  }
}

/** Reads and validates every `*.yaml` file in one fleet directory, checking each file's name matches its `name`. */
async function loadAll<Schema extends z.ZodType<{ name: string }>>(
  repo: string,
  folder: string,
  schema: Schema,
): Promise<z.output<Schema>[]> {
  const dir = join(repo, 'fleet', folder);
  const files = existsSync(dir)
    ? (await readdir(dir)).filter((f) => f.endsWith('.yaml')).toSorted()
    : [];
  return Promise.all(
    files.map(async (file) => {
      const path = join(dir, file);
      const shown = relative(repo, path);
      let raw: unknown;
      try {
        raw = parse(await readFile(path, 'utf8'));
      } catch (error) {
        throw new InvalidFleetFileError(shown, [
          error instanceof Error ? error.message : 'not valid YAML',
        ]);
      }
      const parsed = schema.safeParse(raw);
      if (!parsed.success) {
        throw new InvalidFleetFileError(
          shown,
          parsed.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`),
        );
      }
      const expected = file.slice(0, -'.yaml'.length);
      if (parsed.data.name !== expected) {
        throw new InvalidFleetFileError(shown, [
          `name is "${parsed.data.name}" but the file is named "${expected}"`,
        ]);
      }
      return parsed.data;
    }),
  );
}

export type Fleet = {
  repo: string;
  hosts: Host[];
  roles: Role[];
};

/** Loads every host and role, and checks that each host's roles are declared. */
export async function loadFleet(repo: string): Promise<Fleet> {
  const [hosts, roles] = await Promise.all([
    loadAll(repo, 'hosts', hostSchema),
    loadAll(repo, 'roles', roleSchema),
  ]);
  const known = new Set(roles.map((r) => r.name));
  for (const host of hosts) {
    const missing = host.roles.filter((r) => !known.has(r));
    if (missing.length > 0) {
      throw new InvalidFleetFileError(`fleet/hosts/${host.name}.yaml`, [
        `roles ${missing.join(', ')} have no fleet/roles/<role>.yaml`,
      ]);
    }
  }
  return { repo, hosts, roles };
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

/** Writes a host file, omitting keys that hold their default so files stay short. */
export async function writeHost(repo: string, host: Host): Promise<string> {
  const path = join(repo, 'fleet', 'hosts', `${host.name}.yaml`);
  const {
    name,
    os,
    roles,
    access,
    lifecycle,
    ssh,
    harnesses,
    tags,
    grants,
    checkInInterval,
    notes,
  } = host;
  const document: Record<string, unknown> = { name, os, roles, access, lifecycle };
  if (ssh !== undefined) {
    document.ssh = ssh;
  }
  document.harnesses = harnesses;
  if (tags.length > 0) {
    document.tags = tags;
  }
  if (grants.length > 0) {
    document.grants = grants;
  }
  if (checkInInterval !== undefined && checkInInterval !== null) {
    document.checkInInterval = checkInInterval;
  }
  if (notes !== undefined) {
    document.notes = notes;
  }
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, stringify(document), { flag: 'wx' });
  return relative(repo, path);
}
