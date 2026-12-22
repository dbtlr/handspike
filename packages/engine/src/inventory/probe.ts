import type { Executor } from '../executor/executor.js';
import { inspection } from './inspection.js';
import { checkFullPasswordlessSudo, checkPermission, permissionKey } from './permissions.js';
import type { SudoCommand } from './permissions.js';
import { inventorySchema, maxInventoryBytes, needsFactsSchema } from './schema.js';
import type { Inventory } from './schema.js';

export const inspectionTimeoutMs = 15_000;

export function inspectionArgs(needsFacts: readonly string[]): string[] {
  return ['-c', inspection, 'inspect', ...new Set(needsFactsSchema.parse(needsFacts))];
}

function disks(df: string, issues: string[]) {
  const result: Inventory['disks'] = [];
  for (const line of df.split('\n').slice(1)) {
    if (!line) {
      continue;
    }
    // df -Pk. Keep the mount name, never the device or a remote share's address.
    const [, total, , available, mount] =
      /^.+?\s+(\d+)\s+(-?\d+)\s+(-?\d+)\s+-?\d+%\s+(\/.*)$/u.exec(line) ?? [];
    if (mount && Number.isSafeInteger(Number(total)) && Number.isSafeInteger(Number(available))) {
      result.push({ mount, totalKiB: Number(total), availableKiB: Number(available) });
    } else {
      issues.push('Could not identify a mounted disk.');
    }
  }
  if (!result.length) {
    issues.push('Disk usage unavailable.');
  }
  return result;
}

function positive(value: string) {
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 ? number : null;
}

function invalid(): never {
  throw new Error('Inspection returned incomplete or invalid data.');
}

export function parseInspection(
  stdout: string,
  needsFacts: readonly string[],
  collectedAt: string,
): Inventory {
  if (Buffer.byteLength(stdout) > maxInventoryBytes) {
    throw new Error('Inspection exceeded its output limit.');
  }
  let offset = 0;
  function readField() {
    const end = stdout.indexOf('\0', offset);
    if (end === -1) {
      invalid();
    }
    const value = stdout.slice(offset, end);
    offset = end + 1;
    return value;
  }
  if (readField() !== 'inventory') {
    invalid();
  }
  const inventory = measurements(readField, collectedAt);
  observations(inventory, needsFacts, readField);
  if (offset !== stdout.length) {
    invalid();
  }
  inventory.issues = [...new Set(inventory.issues)];
  const validated = inventorySchema.safeParse(inventory);
  if (!validated.success) {
    invalid();
  }
  return validated.data;
}

function measurements(readField: () => string, collectedAt: string) {
  const issues: string[] = [];
  const inventory: Inventory = {
    collectedAt,
    platform: readField(),
    release: readField(),
    architecture: readField(),
    cpu: readField(),
    cores: positive(readField()),
    memoryBytes: positive(readField()),
    account: readField(),
    groups: readField().split(/\s+/u).filter(Boolean),
    disks: disks(readField(), issues),
    software: [],
    locations: [],
    facts: {},
    issues,
  };
  for (const key of ['release', 'architecture', 'cpu', 'cores', 'memoryBytes'] as const) {
    if (!inventory[key]) {
      issues.push(`Could not measure ${key}.`);
    }
  }
  if (!inventory.groups.length) {
    issues.push('Could not read account groups.');
  }
  return inventory;
}

// Locations can belong to both PATH and the platform defaults. Keep each path
// once while retaining which names were actually found on PATH.
function observations(
  inventory: Inventory,
  needsFacts: readonly string[],
  readField: () => string,
) {
  const { issues } = inventory;
  const checks = new Set([
    'git',
    'homebrew',
    'xcode-tools',
    ...needsFacts.filter((name) => name.startsWith('writable:')),
  ]);
  if (inventory.platform === 'Darwin') {
    checks.add('writable:/opt/homebrew');
  }
  const listed = new Set<string>();
  const folders = new Set<string>();
  const programs = new Set<string>();
  const unresolved = new Set<string>();
  const unresolvedOnPath = new Set<string>();
  let pathGap = false;
  for (let key = readField(); key !== 'end'; key = readField()) {
    const value = readField();
    if (key === 'gap') {
      pathGap = true;
      continue;
    }
    if (key === 'read' || key === 'unknown' || key === 'absent') {
      if (!folders.has(value)) {
        inventory.locations.push({ path: value, status: key });
      }
      folders.add(value);
      if (key === 'unknown') {
        issues.push(`Could not read ${value}.`);
      }
      continue;
    }
    const name = value.slice(value.lastIndexOf('/') + 1);
    if (key === 'unresolved' || key === 'unresolved-path') {
      if (key === 'unresolved-path') {
        unresolvedOnPath.add(name);
      }
      unresolved.add(name);
      issues.push(`Could not resolve ${value}.`);
      continue;
    }
    if (key === 'path' || key === 'executable' || key === 'directory' || key === 'application') {
      if (key === 'path') {
        programs.add(name);
      }
      if (!listed.has(value)) {
        inventory.software.push({ path: value, kind: key === 'path' ? 'executable' : key });
      }
      listed.add(value);
      continue;
    }
    if (!checks.delete(key)) {
      invalid();
    }
    if (value === 'unknown') {
      inventory.facts[key] = {
        status: 'unknown',
        reason: 'The check could not establish an answer.',
      };
    } else if (value === 'no' || value === 'yes') {
      inventory.facts[key] = { status: value };
    } else {
      invalid();
    }
  }
  if (checks.size) {
    invalid();
  }
  for (const [fact, command] of [
    ['git', 'git'],
    ['homebrew', 'brew'],
  ] as const) {
    const unverified = inventory.software.some(
      (entry) =>
        entry.kind === 'executable' &&
        entry.path.endsWith(`/${command}`) &&
        !(inventory.platform === 'Darwin' && entry.path === '/usr/bin/git'),
    );
    if (
      inventory.facts[fact]?.status === 'no' &&
      (pathGap || unverified || unresolved.has(command))
    ) {
      inventory.facts[fact] = {
        status: 'unknown',
        reason: 'Could not verify a working installation.',
      };
    }
  }
  for (const key of needsFacts) {
    if (!key.startsWith('program:')) {
      continue;
    }
    const name = key.slice('program:'.length);
    inventory.facts[key] = programs.has(name)
      ? { status: 'yes' }
      : pathGap || unresolvedOnPath.has(name)
        ? { status: 'unknown', reason: 'Could not check all of PATH.' }
        : { status: 'no' };
  }
}

export async function inspectLocally(
  executor: Executor,
  needsFacts: readonly string[],
  commands: readonly SudoCommand[] = [],
  fullSudo = false,
): Promise<Inventory> {
  const collectedAt = new Date().toISOString();
  const result = await executor.run('/bin/sh', inspectionArgs(needsFacts), {
    timeoutMs: inspectionTimeoutMs,
  });
  if (result?.code !== 0) {
    throw new Error('Could not run inspection.');
  }
  const inventory = parseInspection(result.stdout, needsFacts, collectedAt);
  if (commands.length) {
    const answers = await Promise.all(
      commands.map(
        async (call) => [permissionKey(call), await checkPermission(executor, call)] as const,
      ),
    );
    inventory.passwordlessSudo = Object.fromEntries(answers);
  }
  if (fullSudo) {
    inventory.fullPasswordlessSudo = await checkFullPasswordlessSudo(executor);
  }
  return inventory;
}
