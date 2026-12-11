import { existsSync, statSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';

import { EX_DATAERR, FatalError } from '@loomcli/core';
import { parse } from 'yaml';
import type { z } from 'zod';

import { hostSchema, roleSchema } from './schema.js';
import type { Host, Role } from './schema.js';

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
