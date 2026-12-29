import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { savePrivate } from '@handspike/service/private-file.js';
import { z } from 'zod';

/**
 * The control group that systemd made for this process. Every program that a change starts stays in
 * it, also one that leaves its session or process group, as dpkg does.
 */
export function ownUnit() {
  // Both supported releases have one hierarchy, and its line starts with `0::`.
  const [, path] = /^0::(\/.+)$/mu.exec(readFileSync('/proc/self/cgroup', 'utf8')) ?? [];
  if (!path) {
    throw new Error('Not started by systemd');
  }
  return join('/sys/fs/cgroup', path);
}

const isGone = (error: unknown) =>
  error instanceof Error && 'code' in error && ['ENOENT', 'ENODEV'].includes(String(error.code));

/** The programs in a unit, without its helper. None when systemd has removed the unit. */
function programsIn(unit: string, helper: number) {
  try {
    const list = readFileSync(join(unit, 'cgroup.procs'), 'utf8');
    return list
      .split('\n')
      .filter(Boolean)
      .map(Number)
      .filter((pid) => pid !== helper);
  } catch (error) {
    if (isGone(error)) {
      return [];
    }
    throw error;
  }
}

// eslint-disable-next-line @loomcli/host-bypass -- The host has no name for it.
const helper = process.pid;
const lastUnit = 'unit.json';
const started = z.strictObject({ helper: z.number(), unit: z.string() });

/** Remember where the programs of this change run, for the helpers after this one. */
export function rememberUnit(held: string, unit: string) {
  savePrivate(held, lastUnit, JSON.stringify({ helper, unit }));
}

/** Whether a program of the last change still runs, however that change ended. */
export function lastStillRuns(held: string) {
  const file = join(held, lastUnit);
  if (!existsSync(file)) {
    return false;
  }
  const last = started.parse(JSON.parse(readFileSync(file, 'utf8')));
  return programsIn(last.unit, last.helper).length > 0;
}

function send(pids: number[], signal: 'SIGTERM' | 'SIGKILL') {
  for (const pid of pids) {
    try {
      // eslint-disable-next-line @loomcli/host-bypass -- These are not children of the host.
      process.kill(pid, signal);
    } catch {
      // It ended by itself.
    }
  }
}

/** Wait until no program of this unit is left. After `stop`, ask them to end and then end them. */
export async function finishPrograms(unit: string, stop: AbortSignal, graceMs: number) {
  const left = () => programsIn(unit, helper);
  while (left().length && !stop.aborted) {
    // eslint-disable-next-line no-await-in-loop
    await Bun.sleep(50);
  }
  send(left(), 'SIGTERM');
  const end = performance.now() + graceMs;
  while (left().length) {
    if (performance.now() > end) {
      send(left(), 'SIGKILL');
    }
    // eslint-disable-next-line no-await-in-loop
    await Bun.sleep(50);
  }
}
