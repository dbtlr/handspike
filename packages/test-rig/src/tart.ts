import { homedir } from 'node:os';
import { join } from 'node:path';

import type { CommandResult, Host, Launched } from './host.ts';

export type VmEntry = { name: string; running: boolean };

export class TartError extends Error {
  override name = 'TartError';
}

function describeFailure(what: string, result: CommandResult): string {
  const detail = (result.stderr.trim() || result.stdout.trim()).split('\n').slice(-5).join('\n');
  return `${what} failed (exit ${result.code})${detail ? `: ${detail}` : ''}`;
}

async function tart(host: Host, args: readonly string[], options: Parameters<Host['run']>[1] = {}) {
  const result = await host.run(['tart', ...args], options);
  if (result.code !== 0) {
    throw new TartError(describeFailure(`tart ${args[0] ?? ''}`, result));
  }
  return result;
}

/** Parse the output of `tart list --format json`, keeping the fields the rig reads. */
export function parseVmList(json: string): VmEntry[] {
  const parsed: unknown = JSON.parse(json);
  if (!Array.isArray(parsed)) {
    throw new TartError('tart list did not return a JSON array');
  }
  return parsed.map((entry: unknown) => {
    if (
      typeof entry !== 'object' ||
      entry === null ||
      !('Name' in entry) ||
      typeof entry.Name !== 'string' ||
      !('Running' in entry) ||
      typeof entry.Running !== 'boolean'
    ) {
      throw new TartError('tart list returned an entry without a Name and a Running flag');
    }
    return { name: entry.Name, running: entry.Running };
  });
}

export async function listVms(host: Host): Promise<VmEntry[]> {
  const result = await tart(host, ['list', '--source', 'local', '--format', 'json']);
  return parseVmList(result.stdout);
}

export async function cloneVm(host: Host, image: string, name: string): Promise<void> {
  await tart(host, ['clone', image, name]);
}

/** Where Tart keeps a VM's disk. No Tart command puts an existing disk in a VM. */
function diskPath(name: string): string {
  return join(process.env.TART_HOME ?? join(homedir(), '.tart'), 'vms', name, 'disk.img');
}

/** Create a Linux VM with an empty disk. */
export async function createVm(host: Host, name: string, diskGb: number): Promise<void> {
  await tart(host, ['create', name, '--linux', '--disk-size', String(diskGb)]);
}

/** Give a new VM a copy of a raw disk, which shares the disk's blocks until the VM writes to them. */
export async function fillDisk(host: Host, name: string, disk: string): Promise<void> {
  const copied = await host.run(['cp', '-c', disk, diskPath(name)]);
  if (copied.code !== 0) {
    throw new TartError(describeFailure(`copying the disk of ${name}`, copied));
  }
}

export async function configureVm(
  host: Host,
  name: string,
  size: { cpu: number; memoryMb: number },
): Promise<void> {
  await tart(host, ['set', name, '--cpu', String(size.cpu), '--memory', String(size.memoryMb)]);
}

/**
 * Boot the VM in the background with no window and no shared clipboard. `seed` is a disc that the
 * VM can read and not write.
 */
export function startVm(host: Host, name: string, logFile: string, seed?: string): Launched {
  const disc = seed === undefined ? [] : [`--disk=${seed}:ro`];
  return host.launch(['tart', 'run', name, '--no-graphics', '--no-clipboard', ...disc], logFile);
}

/** The VM's address on the Mac's private network; waits up to `waitSeconds` for it. */
export async function vmAddress(
  host: Host,
  name: string,
  waitSeconds: number,
  signal?: AbortSignal,
): Promise<string> {
  const args = ['ip', name, ...(waitSeconds > 0 ? ['--wait', String(waitSeconds)] : [])];
  const result = await tart(host, args, signal === undefined ? {} : { signal });
  const address = result.stdout.trim();
  if (address === '') {
    throw new TartError(`tart ip ${name} returned no address`);
  }
  return address;
}

/** Run a command inside the VM through its guest agent, without SSH. */
export async function execInVm(
  host: Host,
  name: string,
  argv: readonly string[],
  options: { stdin?: string; signal?: AbortSignal } = {},
): Promise<CommandResult> {
  const interactive = options.stdin === undefined ? [] : ['-i'];
  return host.run(['tart', 'exec', ...interactive, name, ...argv], {
    ...options,
    timeoutMs: 120_000,
  });
}

export async function stopVm(host: Host, name: string): Promise<void> {
  await tart(host, ['stop', name]);
}

export async function deleteVm(host: Host, name: string): Promise<void> {
  await tart(host, ['delete', name]);
}
