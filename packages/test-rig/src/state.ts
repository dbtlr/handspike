import {
  closeSync,
  existsSync,
  fchmodSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

import { isMachineKind, isRigMachineName } from './machines.ts';
import type { MachineKind } from './machines.ts';

/** A test machine that runs, and everything a test needs to log in to it. */
export type Machine = {
  name: string;
  kind: MachineKind;
  address: string;
  port: number;
  user: string;
  passwordFile: string;
  askpassFile: string;
  /** Each `<type> <base64>`, as in a known_hosts line. */
  hostKeys: string[];
};

export type Rig = {
  stateDir: string;
  knownHostsFile: string;
  machines: Machine[];
};

export class RigStateError extends Error {
  override name = 'RigStateError';
}

export const RIG_FILE = 'rig.json';
export const KNOWN_HOSTS_FILE = 'known_hosts';

export function passwordPath(stateDir: string, name: string): string {
  return join(stateDir, `${name}.password`);
}

export function askpassPath(stateDir: string, name: string): string {
  return join(stateDir, `${name}.askpass`);
}

export function logPath(stateDir: string, name: string): string {
  return join(stateDir, `${name}.log`);
}

export function knownHostsPath(stateDir: string): string {
  return join(stateDir, KNOWN_HOSTS_FILE);
}

export function ensureStateDir(stateDir: string): void {
  mkdirSync(stateDir, { mode: 0o700, recursive: true });
}

function writePrivate(path: string, content: string, mode = 0o600): void {
  // Create the file afresh, so the content never sits in an older file with looser permissions.
  rmSync(path, { force: true });
  const fd = openSync(path, 'wx', mode);
  try {
    // The mode given to open is narrowed by the umask; set it exactly, before any content.
    fchmodSync(fd, mode);
    writeFileSync(fd, content);
  } finally {
    closeSync(fd);
  }
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

/** Write the machine's bootstrap credential and the `SSH_ASKPASS` script that prints it. */
export function writeCredential(stateDir: string, name: string, password: string): void {
  const passwordFile = passwordPath(stateDir, name);
  writePrivate(passwordFile, `${password}\n`);
  writePrivate(askpassPath(stateDir, name), `#!/bin/sh\ncat ${shellQuote(passwordFile)}\n`, 0o700);
}

export function readPassword(passwordFile: string): string {
  return readFileSync(passwordFile, 'utf8').trimEnd();
}

/** One known_hosts line per host key, in the form OpenSSH writes for the address and port. */
export function knownHostsLines(machines: readonly Machine[]): string[] {
  return machines.flatMap((machine) => {
    const host = machine.port === 22 ? machine.address : `[${machine.address}]:${machine.port}`;
    return machine.hostKeys.map((key) => `${host} ${key}`);
  });
}

/** Write the `known_hosts` file that logins to the rig's test machines trust. */
export function writeKnownHosts(rig: Rig): void {
  writePrivate(
    rig.knownHostsFile,
    knownHostsLines(rig.machines)
      .map((line) => `${line}\n`)
      .join(''),
  );
}

/** Record the rig in `rig.json`, which `status` reads; written only once the rig is ready. */
export function writeRigRecord(rig: Rig): void {
  writePrivate(join(rig.stateDir, RIG_FILE), `${JSON.stringify(rig, null, 2)}\n`);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

function parseMachine(value: unknown): Machine {
  if (typeof value !== 'object' || value === null) {
    throw new RigStateError('a machine is not an object');
  }
  const record: Record<string, unknown> = Object.fromEntries(Object.entries(value));
  const { name, kind, address, port, user, passwordFile, askpassFile, hostKeys } = record;
  if (
    typeof name !== 'string' ||
    typeof kind !== 'string' ||
    !isMachineKind(kind) ||
    typeof address !== 'string' ||
    typeof port !== 'number' ||
    typeof user !== 'string' ||
    typeof passwordFile !== 'string' ||
    typeof askpassFile !== 'string' ||
    !isStringArray(hostKeys)
  ) {
    throw new RigStateError('a machine is missing a field or has one of the wrong type');
  }
  return { address, askpassFile, hostKeys, kind, name, passwordFile, port, user };
}

/** The rig recorded in the state directory, or null when it holds no `rig.json`. */
export function readRig(stateDir: string): Rig | null {
  const file = join(stateDir, RIG_FILE);
  if (!existsSync(file)) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    throw new RigStateError(`${file} is not valid JSON`, { cause: error });
  }
  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    !('machines' in parsed) ||
    !Array.isArray(parsed.machines)
  ) {
    throw new RigStateError(`${file} has no machines list`);
  }
  return {
    knownHostsFile: knownHostsPath(stateDir),
    machines: parsed.machines.map(parseMachine),
    stateDir,
  };
}

function isRigFile(file: string): boolean {
  return (
    file === RIG_FILE ||
    file === KNOWN_HOSTS_FILE ||
    (isRigMachineName(file) && /\.(?:password|askpass|log)$/u.test(file))
  );
}

/**
 * Delete every file the rig writes, then the directory if nothing else is left in it. Returns
 * whether there was such a file.
 */
export function removeRigFiles(stateDir: string): boolean {
  if (!existsSync(stateDir)) {
    return false;
  }
  const files = readdirSync(stateDir).filter(isRigFile);
  for (const file of files) {
    rmSync(join(stateDir, file), { force: true });
  }
  try {
    rmdirSync(stateDir);
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOTEMPTY')) {
      throw error;
    }
  }
  return files.length > 0;
}
