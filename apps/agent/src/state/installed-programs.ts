import { dirname, join } from 'node:path';

import type { Host } from '@loomcli/core';

import type { InstalledVersions } from './update-record.js';
import { queryVersion, versionQueryTimeoutMs } from './update-record.js';

/** The name of the Agent's binary, and the prefix of its release asset's name. */
export const agentBinaryName = 'handspike-agent';

/** The name of the CLI's binary. */
export const cliBinaryName = 'handspike';

/**
 * The Agent's own binary: the program that starts alone, as a compiled binary does. A run through
 * a runtime and a script, such as `bun run` or a test, has no binary of its own, since the runtime
 * is not the Agent's.
 */
export function ownBinaryOf(host: Pick<Host, 'program'>): string | undefined {
  return host.program.length === 1 ? host.program[0] : undefined;
}

/**
 * The Node's CLI: the file named `handspike` beside the Agent's binary (ADR-0040). The Agent never
 * looks the CLI up on `PATH`, since a CLI elsewhere on the Node is not the Node's CLI.
 */
export function cliBeside(ownBinary: string): string {
  return join(dirname(ownBinary), cliBinaryName);
}

/**
 * The versions `settleAtStart` compares and the report names: the Agent binary and the CLI beside
 * it are each asked for their version, together, each within `timeoutMs`. With no binary of its own
 * the Agent asks neither.
 */
export async function readInstalledVersions(
  host: Pick<Host, 'program' | 'spawn'>,
  running: string,
  timeoutMs = versionQueryTimeoutMs,
): Promise<InstalledVersions> {
  const own = ownBinaryOf(host);
  if (own === undefined) {
    return { cli: undefined, installedAgent: undefined, running };
  }
  const [installedAgent, cli] = await Promise.all([
    queryVersion(host, [own], timeoutMs),
    readCliVersion(host, timeoutMs),
  ]);
  return { cli, installedAgent, running };
}

/**
 * The version of the CLI beside the Agent's binary, asked within `timeoutMs`; `undefined` with no
 * binary of its own, no CLI, or no version. The Agent asks it again at each check-in, since a CLI
 * placed while the Agent runs must reach its reports (ADR-0041).
 */
export async function readCliVersion(
  host: Pick<Host, 'program' | 'spawn'>,
  timeoutMs = versionQueryTimeoutMs,
): Promise<string | undefined> {
  const own = ownBinaryOf(host);
  return own === undefined ? undefined : queryVersion(host, [cliBeside(own)], timeoutMs);
}

/**
 * The build target the Agent was built for, from the release asset's name Loom bakes into a
 * compiled release build: the part after `handspike-agent-`, such as `linux-x64-musl` (ADR-0041).
 * `undefined` when the build carries no asset, such as a run of the source.
 */
export function buildTargetOf(host: Pick<Host, 'release'>): string | undefined {
  const asset = host.release.release?.asset;
  const prefix = `${agentBinaryName}-`;
  if (asset === undefined || !asset.startsWith(prefix) || asset.length === prefix.length) {
    return undefined;
  }
  return asset.slice(prefix.length);
}
