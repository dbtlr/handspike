import { setTimeout as sleep } from 'node:timers/promises';

import { z } from 'zod';

import type { Executor } from '../../executor/executor.js';
import type { Formula } from '../../formula/formula.js';
import { label, launchAgentState, managerEnv, startWait, waitUntil } from './service.js';
import type { Wait } from './service.js';
import { accountName, mustRun } from './shared.js';

const stoppedFields = {
  /** The account the Agent manages and runs as. */
  account: accountName,
  /** Whether the Agent must be stopped; when false, the operation holds without asking. */
  stopped: z.boolean(),
};

const stoppedInputs = z.union([
  z.strictObject({ system: z.literal('linux'), ...stoppedFields }),
  z.strictObject({
    system: z.literal('macos'),
    /** Which service runs the Agent, as `agent.service` names it. */
    unit: z.enum(['daemon', 'login-session']),
    ...stoppedFields,
  }),
]);

export type StoppedInputs = z.infer<typeof stoppedInputs>;

/**
 * Whether the Agent's service is up, or null when the operation did not need to ask. Up is wider
 * than running: a service waiting to be started again by its manager, as `Restart=always` and
 * `KeepAlive` do for an Agent that keeps exiting, would take the Agent's state folder back from
 * `pair`, so it counts as up.
 */
export type StoppedFound = { running: boolean | null };

/**
 * The states `systemctl is-active` names for a unit that runs or is about to: starting, waiting to
 * start again, stopping, or reloading. A unit in any of them can hold the Agent's state folder.
 */
const upStates = new Set(['active', 'activating', 'deactivating', 'reloading', 'refreshing']);

/** How long apply waits for launchd to unload the job: past its default exit timeout of 20 s. */
export const stopWait: Wait = { attempts: 100, intervalMs: 250 };

/** The states `systemctl is-active` names for a unit that holds nothing. */
const downStates = new Set(['inactive', 'failed']);

/**
 * Whether the systemd user unit is up, asked as the account: true or false from a state systemd
 * names; false when the account's user manager has no bus yet, as just after lingering is turned
 * on, and the system manager confirms that `user@<uid>.service` does not run, since no Agent runs
 * under it; otherwise, such as on a broken connection to the bus, what systemd said, since the unit
 * could be up.
 */
async function unitUp(executor: Executor, uid: string): Promise<boolean | string> {
  // A user manager still starting, as on a first boot after lingering is turned on, has no bus
  // yet; its answer is waited for, as long as a start is.
  let up: boolean | string | 'starting' = 'starting';
  for (let attempt = 0; attempt < startWait.attempts && up === 'starting'; attempt += 1) {
    if (attempt > 0) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- the wait between looks.
      await sleep(startWait.intervalMs);
    }
    // oxlint-disable-next-line eslint/no-await-in-loop -- each look waits for the one before.
    up = await unitUpOnce(executor, uid);
  }
  return up === 'starting'
    ? `the user manager user@${uid}.service was still starting after ${String((startWait.attempts * startWait.intervalMs) / 1000)} seconds`
    : up;
}

// One look at the unit, or `starting` while the account's user manager is still starting.
async function unitUpOnce(executor: Executor, uid: string): Promise<boolean | string | 'starting'> {
  const answer = await executor.run('systemctl', ['--user', 'is-active', `${label}.service`], {
    env: managerEnv(uid),
  });
  if (answer === undefined) {
    throw new Error('systemctl is not installed');
  }
  const state = answer.stdout.trim();
  if (upStates.has(state)) {
    return true;
  }
  if (downStates.has(state)) {
    return false;
  }
  // A bus socket that does not exist means the user manager does not run, so no unit of it does,
  // once the system manager says so too: a manager it calls up has lost its socket, not stopped.
  if (/Failed to connect to (?:user scope )?bus.*No such file or directory/u.test(answer.stderr)) {
    const manager = await executor.run('systemctl', ['is-active', `user@${uid}.service`]);
    // An unknown unit is inactive too.
    const managerState = manager?.stdout.trim() ?? '';
    if (downStates.has(managerState)) {
      return false;
    }
    if (managerState === 'activating') {
      return 'starting';
    }
    return `systemctl --user is-active answered ${String(answer.code)}: ${answer.stderr.trim()}; systemctl is-active user@${uid}.service answered ${String(manager?.code)}: ${managerState || manager?.stderr.trim()}`;
  }
  return `systemctl --user is-active answered ${String(answer.code)}: ${answer.stderr.trim() || state}`;
}

/** Whether launchd holds the daemon's job loaded, running or waiting to run again. */
async function daemonLoaded(executor: Executor): Promise<boolean> {
  const answer = await executor.run('launchctl', ['print', `system/${label}`]);
  if (answer === undefined) {
    throw new Error('launchctl is not installed');
  }
  return answer.code === 0;
}

/**
 * The Agent's service is not running, when `stopped` asks for it: the Hub stops the Agent before it
 * pairs it again, since the Agent's `pair` refuses while the Agent holds its state folder, and
 * `agent.service` then starts it with the new pairing (ADR-0033). When `stopped` is false it holds
 * without probing anything.
 *
 * It asks as `agent.service` does: on Linux, as the account, whether its systemd user unit is
 * active, and stops it with `systemctl --user stop`; on macOS, as root, whether launchd runs the
 * LaunchDaemon's job, and stops it with `launchctl bootout`, which leaves the daemon's file for
 * `agent.service` to load again; for a login-session agent, as the account, whether launchd holds
 * it in the account's `gui/<uid>` domain, and boots it out of that domain. An account with no
 * desktop session has no such domain, so no Agent runs there. The formula states the highest
 * privilege it needs, `sudo`. The Hub picks the executor by system and arrangement: only the
 * LaunchDaemon needs root.
 */
export const agentStopped: Formula<StoppedInputs, StoppedFound> = {
  name: 'agent.stopped',
  version: 1,
  privilege: 'sudo',
  inputs: stoppedInputs,
  subject: (inputs) => inputs.account,
  describe: (inputs) =>
    inputs.stopped
      ? `stop the Agent of ${inputs.account} before it is paired again`
      : `leave the Agent of ${inputs.account} as it is`,
  async probe(ctx, inputs) {
    if (!inputs.stopped) {
      return { known: true, found: { running: null } };
    }
    if (inputs.system === 'macos' && inputs.unit === 'login-session') {
      const uid = (await mustRun(ctx.executor, 'id', ['-u'])).stdout.trim();
      return {
        known: true,
        found: { running: (await launchAgentState(ctx.executor, uid)).loaded },
      };
    }
    if (inputs.system === 'macos') {
      return { known: true, found: { running: await daemonLoaded(ctx.executor) } };
    }
    const uid = (await mustRun(ctx.executor, 'id', ['-u'])).stdout.trim();
    const up = await unitUp(ctx.executor, uid);
    if (typeof up === 'string') {
      return { known: false, reason: up, findings: { account: inputs.account } };
    }
    return { known: true, found: { running: up } };
  },
  check: (inputs, found) => !inputs.stopped || found.running === false,
  async apply(ctx, inputs) {
    if (inputs.system === 'macos' && inputs.unit === 'login-session') {
      const uid = (await mustRun(ctx.executor, 'id', ['-u'])).stdout.trim();
      await mustRun(ctx.executor, 'launchctl', ['bootout', `gui/${uid}/${label}`]);
      await waitUntil(async () => !(await launchAgentState(ctx.executor, uid)).loaded, stopWait);
      return { ok: true, detail: `stopped the login-session agent ${label}` };
    }
    if (inputs.system === 'macos') {
      await mustRun(ctx.executor, 'launchctl', ['bootout', `system/${label}`]);
      // launchd answers the bootout before it has unloaded the job, and gives the job up to its
      // exit timeout, 20 seconds by default, to end; the verify asks once.
      await waitUntil(async () => !(await daemonLoaded(ctx.executor)), stopWait);
      return { ok: true, detail: `stopped the LaunchDaemon ${label}` };
    }
    const uid = (await mustRun(ctx.executor, 'id', ['-u'])).stdout.trim();
    await mustRun(ctx.executor, 'systemctl', ['--user', 'stop', `${label}.service`], {
      env: managerEnv(uid),
    });
    return { ok: true, detail: `stopped the systemd user unit ${label}.service` };
  },
};
