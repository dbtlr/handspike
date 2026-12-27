import { appendFileSync, closeSync, mkdtempSync, openSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import type { ExitCode, Host, Out } from '@loomcli/core';
import { z } from 'zod';

import { AccessError, declareLogin, readFleet } from './declaration.js';
import { requireHub } from './record.js';
import { options, strict, trustProblem } from './ssh.js';

type Request = {
  /** The words to run on the Node, or none for an interactive session. */
  command: readonly string[];
  fleet: string;
  host: Pick<Host, 'spawn' | 'tmpdir'>;
  node: string;
  out: Pick<Out, 'error' | 'warn'>;
  signal: AbortSignal;
  state: string;
  user: string | undefined;
};

/** One line of the session record, as docs/access.md states it. */
type Session = {
  account: string;
  endedAt: string;
  exitStatus: number;
  kind: 'command' | 'session';
  node: string;
  startedAt: string;
};

const file = 'sessions.jsonl';
const now = () => new Date().toISOString();

// The operator's own settings choose the route and the keys. These come on top of the rules that
// every connection follows, and keep a setting made for a tunnel from ending with status 0 although
// nothing ran. The log then says whether a login happened, and never holds the command.
const foreground = options({
  ConnectTimeout: '10',
  ControlMaster: 'no',
  ForkAfterAuthentication: 'no',
  LogLevel: 'VERBOSE',
  SessionType: 'default',
  StdinNull: 'no',
  Tunnel: 'no',
});

// Loom ends a cancelled run with these, whatever a middleware states.
const interruptions = { SIGHUP: 129, SIGQUIT: 131, SIGTERM: 143 } as const;
const cancelled = z.object({ source: z.enum(['SIGHUP', 'SIGQUIT', 'SIGTERM']) });
function interruption(signal: AbortSignal): ExitCode {
  const { data } = cancelled.safeParse(signal.reason);
  return data ? interruptions[data.source] : 130;
}

const isStatus = (code: number): code is ExitCode =>
  Number.isInteger(code) && code >= 0 && code <= 255;
const loggedIn = /^Authenticated to .*$/mu;

/** The last thing ssh said, without anything in it that could act on a terminal. */
function lastWords(log: string): string {
  const said = log.trimEnd().split('\n').at(-1) ?? '';
  const text = said.replaceAll(/\p{Cc}/gu, '').trim();
  return text && ` SSH said: ${text}`;
}

function loginProblem(node: string, address: string, account: string, log: string): string {
  const untrusted = trustProblem(node, address, log);
  if (untrusted !== null) {
    return untrusted;
  }
  const reason = lastWords(log);
  if (!reason) {
    // ssh reports a mistake in its settings before it opens its log.
    return 'Read what ssh printed above. It must be OpenSSH 8.7 or later.';
  }
  if (/Permission denied|Too many authentication failures/u.test(log)) {
    return `${node} refused the login to ${account}. Check that a key on this machine is approved for that account.${reason}`;
  }
  if (/kex_exchange_identification|Connection (?:closed|reset)/u.test(log)) {
    return `${node} dropped the connection. Some systems do that for a while after several failed logins, so wait a minute before the next try.${reason}`;
  }
  return `Check the address of ${node}, and that ssh from this machine works.${reason}`;
}

/** Everything that must hold before a connection is opened. */
function prepare({ command, fleet, node, state, user }: Request) {
  try {
    requireHub(state);
    if (command.length > 0 && !command.join(' ').trim()) {
      throw new AccessError('The command after -- is empty. Leave out -- to open a session.');
    }
    return declareLogin(readFleet(fleet), node, user);
  } catch (error) {
    if (error instanceof AccessError) {
      throw new AccessError(`Refused, and nothing was sent to ${node}. ${error.message}`);
    }
    throw error;
  }
}

/** Runs ssh on this command's own streams. Its log is null when ssh did not start. */
async function runSsh(
  { command, host, signal }: Request,
  { account, address }: { account: string; address: string },
) {
  const folder = mkdtempSync(join(host.tmpdir, 'hs-'));
  const path = join(folder, 'log');
  // Held open, because a system may clear old temporary files while a long session lasts.
  const log = openSync(path, 'w+', 0o600);
  try {
    const result = await host.spawn(
      'ssh',
      [
        ...options({ RequestTTY: command.length > 0 ? 'no' : 'auto' }),
        ...foreground,
        ...strict,
        '-E',
        path,
        '-S',
        'none',
        '-l',
        account,
        '--',
        address,
        ...command,
      ],
      { signal, stderr: 'inherit', stdin: 'inherit', stdout: 'inherit' },
    ).exited;
    if (result.kind !== 'exited') {
      return { code: 255 as const, log: null };
    }
    // An ssh that a signal ended here gave no status of its own.
    const code = !result.signal && isStatus(result.code) ? result.code : 255;
    return { code, log: readFileSync(log, 'utf8') };
  } finally {
    closeSync(log);
    rmSync(folder, { force: true, recursive: true });
  }
}

/** Opens one SSH session, or runs one command, and gives the status to exit with. */
export async function openSession(request: Request): Promise<ExitCode> {
  const { command, node, out, signal, state } = request;
  const login = prepare(request);
  const startedAt = now();
  const { code, log } = await runSsh(request, login);
  if (log === null || !loggedIn.test(log)) {
    if (!signal.aborted) {
      const problem =
        log === null
          ? 'Cannot start ssh on this machine.'
          : loginProblem(node, login.address, login.account, log);
      await out.error(`SSH did not log in to ${node}, so nothing ran. ${problem}`);
    }
    return 255;
  }
  const exitStatus = signal.aborted ? interruption(signal) : code;
  // ssh ends its log with totals. Without them it gave up, and its last line is the reason.
  if (exitStatus === 255 && !/^Transferred: /mu.test(log)) {
    const reason = lastWords(log.slice(log.search(loggedIn)).replace(loggedIn, ''));
    await out.error(
      `The connection to ${node} was lost. What ran may have finished or not.${reason}`,
    );
  }
  const session: Session = {
    account: login.account,
    endedAt: now(),
    exitStatus,
    kind: command.length > 0 ? 'command' : 'session',
    node,
    startedAt,
  };
  try {
    appendFileSync(join(state, file), `${JSON.stringify(session)}\n`, { mode: 0o600 });
  } catch {
    await out.warn(`This session is not on record. Cannot write ${file} in the Hub directory.`);
  }
  return exitStatus;
}
