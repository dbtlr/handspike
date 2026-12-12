import { setTimeout as sleep } from 'node:timers/promises';

import { z } from 'zod';

import type { Executor } from '../../executor/executor.js';
import { readText, resolvePath } from '../../executor/executor.js';
import { errorLines } from '../../executor/output.js';
import { childPath } from '../../executor/path.js';
import type { Formula, Probed } from '../../formula/formula.js';
import { absolutePath, accountName, mustRun } from './shared.js';

/** The label of the Agent's service: Loom's unit and the LaunchDaemon's job. */
export const label = 'dev.handspike.agent';

const serviceFields = {
  /** The account the Agent manages and runs as. */
  account: accountName,
  /** The account's copy of the Agent binary, which the service runs. */
  agent: absolutePath,
  /** Where the Agent listens, as `<host>:<port>`. */
  listen: z
    .string()
    .regex(/^\S+:[1-9]\d{0,4}$/)
    .refine((value) => Number(value.slice(value.lastIndexOf(':') + 1)) <= 65_535),
  /** The Agent's state folder. */
  state: absolutePath,
};

const serviceInputs = z.union([
  z.strictObject({ system: z.literal('linux'), ...serviceFields }),
  z.strictObject({
    system: z.literal('macos'),
    /** The LaunchDaemon, which starts at boot, installed by root (the server pattern). */
    unit: z.literal('daemon'),
    ...serviceFields,
    /**
     * The Hub's root-owned checked copy of its build, which root runs to install the LaunchDaemon,
     * so root never runs `agent`, which the account can change.
     */
    installer: absolutePath,
  }),
  z.strictObject({
    system: z.literal('macos'),
    /** A launchd agent in the account's login session, which the account installs itself. */
    unit: z.literal('login-session'),
    ...serviceFields,
  }),
]);

export type ServiceInputs = z.infer<typeof serviceInputs>;

/** What the installed service names: its program's words, its variables, and on macOS its account. */
export type InstalledService = {
  words: string[];
  variables: Record<string, string>;
  /** The account the LaunchDaemon runs as; null for a systemd user unit, which is the account's own. */
  account: string | null;
};

/**
 * The service: its installed file, or none; whether it runs; the account's user ID where the
 * formula reads it; and, for a login-session agent, whether the account has a desktop session.
 */
export type ServiceFound = {
  unit: InstalledService | null;
  running: boolean;
  uid: string | null;
  session?: boolean;
};

const unitPath = `~/.config/systemd/user/${label}.service`;
const daemonPath = childPath('/Library/LaunchDaemons', `${label}.plist`);
const launchAgentPath = `~/Library/LaunchAgents/${label}.plist`;

/** One systemd word as Loom quotes it: `$`, `\`, `"`, and `%` escaped inside double quotes. */
const quotedWord = /"((?:[^"\\%$]|\\[\\"]|%%|\$\$)*)"/gy;

/** Undoes the escapes of an `ExecStart=` word as Loom writes it: `\\`, `\"`, `%%`, and `$$`. */
const unescapeWord = (text: string): string =>
  text.replaceAll(
    /\\(.)|%%|\$\$/g,
    (whole, escaped: string | undefined) => escaped ?? whole[0] ?? '',
  );

/**
 * Undoes the escapes of an `Environment=` assignment as Loom writes it: `\\`, `\"`, `%%`, `\n`,
 * `\r`, and `\t`. Loom doubles no `$` there, so `$$` stays as it is.
 */
const unescapeVariable = (text: string): string =>
  text.replaceAll(/\\(.)|%%/g, (whole, escaped: string | undefined) =>
    escaped === undefined ? '%' : ({ n: '\n', r: '\r', t: '\t' }[escaped] ?? escaped),
  );

/** The words of an `ExecStart=` line Loom wrote, or undefined for one it did not. */
function execWords(line: string): string[] | undefined {
  const words: string[] = [];
  const text = line.slice('ExecStart='.length);
  quotedWord.lastIndex = 0;
  while (quotedWord.lastIndex < text.length) {
    const match = quotedWord.exec(text);
    if (match === null) {
      return undefined;
    }
    words.push(unescapeWord(match[1] ?? ''));
    if (quotedWord.lastIndex < text.length) {
      if (text[quotedWord.lastIndex] !== ' ') {
        return undefined;
      }
      quotedWord.lastIndex += 1;
    }
  }
  return words.length > 0 ? words : undefined;
}

/**
 * What a systemd unit Loom's service plugin wrote names: the words of its one `ExecStart=` line,
 * and its `Environment=` assignments, a later one for a name winning, as for systemd. Undefined for
 * a unit Loom did not write.
 */
export function readLoomUnit(text: string): InstalledService | undefined {
  const lines = text.split('\n');
  const exec = lines.filter((line) => line.startsWith('ExecStart='));
  const words = exec.length === 1 ? execWords(exec[0] ?? '') : undefined;
  if (words === undefined) {
    return undefined;
  }
  const variables: Record<string, string> = {};
  for (const line of lines.filter((each) => each.startsWith('Environment='))) {
    const quoted = /^Environment="((?:[^"%\\]|\\[\\"nrt]|%%)*)"$/.exec(line)?.[1];
    const assignment = quoted === undefined ? undefined : unescapeVariable(quoted);
    const equals = assignment?.indexOf('=') ?? -1;
    if (assignment === undefined || equals <= 0) {
      return undefined;
    }
    variables[assignment.slice(0, equals)] = assignment.slice(equals + 1);
  }
  return { words, variables, account: null };
}

/** What a LaunchDaemon's job names, from `plutil -convert json`, or undefined for one it cannot read. */
export function readDaemonJob(json: string): InstalledService | undefined {
  const schema = z.object({
    ProgramArguments: z.array(z.string()).min(1),
    EnvironmentVariables: z.record(z.string(), z.string()).default({}),
    UserName: z.string(),
  });
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    return undefined;
  }
  const job = schema.safeParse(value);
  return job.success
    ? {
        words: job.data.ProgramArguments,
        variables: job.data.EnvironmentVariables,
        account: job.data.UserName,
      }
    : undefined;
}

/**
 * What a login-session agent's job names, from `plutil -convert json`, or undefined for one it
 * cannot read. It has no `UserName`: launchd runs it in the account's own session.
 */
export function readLaunchAgentJob(json: string): InstalledService | undefined {
  const schema = z.object({
    ProgramArguments: z.array(z.string()).min(1),
    EnvironmentVariables: z.record(z.string(), z.string()).default({}),
  });
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    return undefined;
  }
  const job = schema.safeParse(value);
  return job.success
    ? { words: job.data.ProgramArguments, variables: job.data.EnvironmentVariables, account: null }
    : undefined;
}

/**
 * The exits of `launchctl print gui/<uid>[/<label>]` for an account with no desktop session, so no
 * `gui/<uid>` domain: 125, "Domain does not support specified action", as macOS 15 gives, or 112,
 * no such domain.
 */
const noSessionCodes = new Set([112, 125]);

/**
 * Whether the account, as the executor acts, has a desktop session, which its login-session agent
 * runs in: `launchctl print gui/<uid>` answers. Throws on any other answer.
 */
export async function desktopSession(executor: Executor, uid: string): Promise<boolean> {
  const answer = await executor.run('launchctl', ['print', `gui/${uid}`]);
  if (answer === undefined) {
    throw new Error('launchctl is not installed');
  }
  if (answer.code === 0) {
    return true;
  }
  if (noSessionCodes.has(answer.code)) {
    return false;
  }
  throw new Error(`launchctl print gui/${uid} failed: ${errorLines(answer)}`);
}

/**
 * Whether launchd holds the login-session agent's job in the account's `gui/<uid>` domain, and
 * whether it runs, from `launchctl print gui/<uid>/<label>`. Neither when the job is not loaded
 * (113) or the account has no desktop session.
 */
export async function launchAgentState(
  executor: Executor,
  uid: string,
): Promise<{ loaded: boolean; running: boolean }> {
  const answer = await executor.run('launchctl', ['print', `gui/${uid}/${label}`]);
  if (answer === undefined) {
    throw new Error('launchctl is not installed');
  }
  if (answer.code === 113 || noSessionCodes.has(answer.code)) {
    return { loaded: false, running: false };
  }
  if (answer.code !== 0) {
    throw new Error(`launchctl print gui/${uid}/${label} failed: ${errorLines(answer)}`);
  }
  return { loaded: true, running: /^\s*state = running$/m.test(answer.stdout) };
}

/** The variables the Agent's systemd user manager is reached with: its runtime folder. */
export const managerEnv = (uid: string): Record<string, string> => ({
  XDG_RUNTIME_DIR: `/run/user/${uid}`,
});

/** Whether the systemd user unit is active, asked as the account. */
export async function unitActive(executor: Executor, uid: string): Promise<boolean> {
  const answer = await executor.run('systemctl', ['--user', 'is-active', `${label}.service`], {
    env: managerEnv(uid),
  });
  if (answer === undefined) {
    throw new Error('systemctl is not installed');
  }
  return answer.stdout.trim() === 'active';
}

/** Whether launchd runs the daemon's job, from `launchctl print system/<label>`. */
export async function daemonRunning(executor: Executor): Promise<boolean> {
  const answer = await executor.run('launchctl', ['print', `system/${label}`]);
  if (answer === undefined) {
    throw new Error('launchctl is not installed');
  }
  return answer.code === 0 && /^\s*state = running$/m.test(answer.stdout);
}

/** How long and how often a wait looks: a number of looks, and the time between them. */
export type Wait = { attempts: number; intervalMs: number };

/**
 * How long apply waits for a service it started to be running: a service manager answers the
 * install before the job runs (launchd reports it as spawning first).
 */
export const startWait: Wait = { attempts: 40, intervalMs: 250 };

/**
 * Waits until `condition` answers true, looking as `wait` says, and answers whether it did. Apply
 * waits for what it changed to show before the verify that follows it, which asks once.
 */
export async function waitUntil(condition: () => Promise<boolean>, wait: Wait): Promise<boolean> {
  for (let attempt = 0; attempt < wait.attempts; attempt += 1) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- each look waits for the one before.
    if (await condition()) {
      return true;
    }
    // oxlint-disable-next-line eslint/no-await-in-loop -- the wait between looks.
    await sleep(wait.intervalMs);
  }
  return false;
}

/** The installed service file: none, what it names, or a shape the formula does not know. */
async function installed(
  executor: Executor,
  inputs: ServiceInputs,
): Promise<Probed<InstalledService | null>> {
  const path =
    inputs.system === 'linux'
      ? resolvePath(executor, unitPath)
      : inputs.unit === 'login-session'
        ? resolvePath(executor, launchAgentPath)
        : daemonPath;
  const info = await executor.stat(path);
  if (info === null) {
    return { known: true, found: null };
  }
  if (info.type !== 'file') {
    return {
      known: false,
      reason: `a ${info.type} is at ${path}, not the Agent's service file`,
      findings: { path, type: info.type, linkTarget: info.linkTarget },
    };
  }
  if (inputs.system === 'linux') {
    const unit = readLoomUnit((await readText(executor, path)) ?? '');
    return unit === undefined
      ? { known: false, reason: `${path} is not a unit Loom wrote`, findings: { path } }
      : { known: true, found: unit };
  }
  const converted = await executor.run('plutil', ['-convert', 'json', '-o', '-', path]);
  const read = inputs.unit === 'login-session' ? readLaunchAgentJob : readDaemonJob;
  const job = converted?.code === 0 ? read(converted.stdout) : undefined;
  return job === undefined
    ? {
        known: false,
        reason: `plutil cannot read ${path} as the Agent's job`,
        findings: {
          path,
          plutil: converted === undefined ? 'not installed' : errorLines(converted),
        },
      }
    : { known: true, found: job };
}

/**
 * The Agent's service, installed to run the account's copy of the Agent with the address and state
 * folder the Hub chose, and running (ADR-0033). On Linux it is the account's systemd user unit,
 * which Loom's service plugin writes at `~/.config/systemd/user/dev.handspike.agent.service`,
 * carried out as the account. On macOS, `unit` names which service: under the server pattern the
 * LaunchDaemon at `/Library/LaunchDaemons/dev.handspike.agent.plist`, which runs as the account,
 * carried out as root; on a Node that is one account the launchd agent in the account's login
 * session at `~/Library/LaunchAgents/dev.handspike.agent.plist`, carried out as the account. Its
 * stated privilege is `sudo`, the highest of them; the Hub picks the account each operation acts
 * as (ADR-0032).
 *
 * The service holds when its program's words are the account's copy and `serve`, its variables
 * name the address and the state folder, the LaunchDaemon runs as the account, and it is running,
 * or, for a login-session agent, the account has no desktop session for it to run in, so launchd
 * starts it at the account's next login. A service file that is not a file, or that Loom or
 * launchd did not write in a form it reads, is a shape it does not know. Apply installs it again,
 * which also starts it where it can: on Linux and in a login session the account runs its own
 * copy's `service install`; for the LaunchDaemon root runs the Hub's checked installer, never the
 * account's copy, naming that copy with `--unit-program`. On Linux its detail says when lingering
 * is off for the account, so the Agent stops when the account's last session ends.
 */
export const agentService: Formula<ServiceInputs, ServiceFound> = {
  name: 'agent.service',
  version: 1,
  privilege: 'sudo',
  inputs: serviceInputs,
  subject: (inputs) => inputs.account,
  describe: (inputs) => `install and start the Agent's service for ${inputs.account}`,
  async probe(ctx, inputs) {
    const unit = await installed(ctx.executor, inputs);
    if (!unit.known) {
      return unit;
    }
    if (inputs.system === 'macos' && inputs.unit === 'login-session') {
      const uid = (await mustRun(ctx.executor, 'id', ['-u'])).stdout.trim();
      const session = await desktopSession(ctx.executor, uid);
      const { running } = session ? await launchAgentState(ctx.executor, uid) : { running: false };
      return { known: true, found: { unit: unit.found, running, uid, session } };
    }
    if (inputs.system === 'macos') {
      const running = await daemonRunning(ctx.executor);
      return { known: true, found: { unit: unit.found, running, uid: null } };
    }
    const uid = (await mustRun(ctx.executor, 'id', ['-u'])).stdout.trim();
    const running = await unitActive(ctx.executor, uid);
    return { known: true, found: { unit: unit.found, running, uid } };
  },
  check: (inputs, found) =>
    found.unit !== null &&
    found.unit.words.length === 2 &&
    found.unit.words[0] === inputs.agent &&
    found.unit.words[1] === 'serve' &&
    found.unit.variables.HANDSPIKE_AGENT_LISTEN === inputs.listen &&
    found.unit.variables.HANDSPIKE_AGENT_STATE === inputs.state &&
    (inputs.system === 'linux' ||
      inputs.unit === 'login-session' ||
      found.unit.account === inputs.account) &&
    // A login-session agent with no desktop session to run in is as settled as it can be: launchd
    // loads it at the account's next login.
    (found.running || found.session === false),
  async apply(ctx, inputs, found) {
    if (inputs.system === 'macos' && inputs.unit === 'login-session') {
      const uid = found.uid ?? (await mustRun(ctx.executor, 'id', ['-u'])).stdout.trim();
      await mustRun(ctx.executor, inputs.agent, ['service', 'install'], {
        env: { HANDSPIKE_AGENT_LISTEN: inputs.listen, HANDSPIKE_AGENT_STATE: inputs.state },
      });
      if (!(await desktopSession(ctx.executor, uid))) {
        return {
          ok: true,
          detail: `installed the login-session agent ${label}; ${inputs.account} has no desktop session, so it starts at their next login`,
        };
      }
      const running = await waitUntil(
        async () => (await launchAgentState(ctx.executor, uid)).running,
        startWait,
      );
      return {
        ok: true,
        detail: `installed and started the login-session agent ${label}${running ? '' : ', which launchd did not report running in time'}`,
      };
    }
    if (inputs.system === 'macos') {
      await mustRun(ctx.executor, inputs.installer, [
        'service',
        'install',
        '--account',
        inputs.account,
        '--unit-listen',
        inputs.listen,
        '--unit-state',
        inputs.state,
        '--unit-program',
        inputs.agent,
      ]);
      const running = await waitUntil(async () => daemonRunning(ctx.executor), startWait);
      return {
        ok: true,
        detail: `installed and started the LaunchDaemon ${label}${running ? '' : ', which launchd did not report running in time'}`,
      };
    }
    const uid = found.uid ?? (await mustRun(ctx.executor, 'id', ['-u'])).stdout.trim();
    await mustRun(ctx.executor, inputs.agent, ['service', 'install'], {
      env: {
        HANDSPIKE_AGENT_LISTEN: inputs.listen,
        HANDSPIKE_AGENT_STATE: inputs.state,
        ...managerEnv(uid),
      },
    });
    const running = await waitUntil(async () => unitActive(ctx.executor, uid), startWait);
    const lingering = await ctx.executor.run('loginctl', ['show-user', uid, '--property=Linger']);
    const lingers = lingering?.code === 0 && /^Linger=yes$/mu.test(lingering.stdout);
    return {
      ok: true,
      detail: `installed and started the systemd user unit ${label}.service${running ? '' : ', which systemd did not report active in time'}${lingers ? '' : `; lingering is off for ${inputs.account}, so the Agent stops when their last session ends and starts at their next login`}`,
    };
  },
};
