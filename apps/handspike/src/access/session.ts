import {
  appendFileSync,
  closeSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeSync,
} from 'node:fs';
import { join } from 'node:path';

import type { ExitCode, Host, Out } from '@loomcli/core';
import { z } from 'zod';

import { AccessError, declareLogin, readFleet } from './declaration.js';
import { requireHub } from './record.js';
import { options, strictFor, trustProblem } from './ssh.js';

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
  LogVerbose: 'none',
  SessionType: 'default',
  StdinNull: 'no',
  Tunnel: 'no',
});

// Loom ends a cancelled run with these, whatever a middleware states.
const interruptions = { SIGHUP: 129, SIGTERM: 143 } as const;
const cancelled = z.object({ source: z.enum(['SIGHUP', 'SIGTERM']) });
function interruption(signal: AbortSignal): ExitCode {
  const { data } = cancelled.safeParse(signal.reason);
  return data ? interruptions[data.source] : 130;
}

const isStatus = (code: number): code is ExitCode =>
  Number.isInteger(code) && code >= 0 && code <= 255;

/** What ssh logged after it logged in, or null when it never did. */
function afterLogin(log: string): string | null {
  // The text of a disconnect comes from the other side, which may have proved nothing yet and may
  // imitate a login. No login follows a disconnect.
  const [own = ''] = log.split(/^Received disconnect from /mu);
  const login = /^Authenticated to .*$/mu.exec(own);
  return login ? log.slice(login.index + login[0].length) : null;
}

/** The last reason ssh gave, without anything in it that could act on a terminal. */
function lastWords(log: string): string {
  const lines = log
    .split('\n')
    .filter((line) => line.trim() && !line.startsWith('Disconnected from '));
  const said = lines.at(-1) ?? '';
  const text = said.replaceAll(/\p{Cc}/gu, '').trim();
  return text && ` SSH said: ${text}`;
}

/** Why ssh failed after the login, or null when the session ended in order. */
function sessionProblem(node: string, after: string): string | null {
  // ssh ends its log with totals, and says nothing before them when all went well.
  const [said = '', totals] = after.split(/^Transferred: /mu);
  return totals === undefined || said.trim()
    ? `SSH to ${node} failed after the login. What ran may have finished or not.${lastWords(said)}`
    : null;
}

function loginProblem(node: string, address: string, account: string, log: string): string {
  const untrusted = trustProblem(node, address, log);
  if (untrusted !== null) {
    return untrusted;
  }
  const reason = lastWords(log);
  if (!reason) {
    // ssh reports a mistake on its command line, such as an option it does not know, before it
    // opens its log.
    return 'Read what ssh printed above. It must be OpenSSH 8.7 or later.';
  }
  if (/Permission denied|Too many authentication failures/u.test(log)) {
    return `${node} refused the login to ${account}. Check that a key on this machine is approved for that account.${reason}`;
  }
  // An unknown port is the ProxyCommand or the jump host, and the Node was never reached.
  if (
    /kex_exchange_identification|Connection (?:closed|reset)/u.test(log) &&
    !log.includes('UNKNOWN port')
  ) {
    return `${node} dropped the connection. Some systems do that for a while after several failed logins, so wait a minute before the next try.${reason}`;
  }
  return `Check the address of ${node}, and that ssh from this machine works.${reason}`;
}

type Log = { descriptor: number; folder: string; path: string };

/** Opens the file that ssh logs to, and proves that it can be written. */
function openLog(tmpdir: string): Log {
  let folder: string | undefined;
  try {
    folder = mkdtempSync(join(tmpdir, 'hs-'));
    const path = join(folder, 'log');
    // Held open, because a system may clear old temporary files while a long session lasts.
    const descriptor = openSync(path, 'w+', 0o600);
    // On a full disk an empty log would otherwise look like a login that never happened.
    writeSync(descriptor, '\n');
    return { descriptor, folder, path };
  } catch {
    if (folder !== undefined) {
      rmSync(folder, { force: true, recursive: true });
    }
    throw new AccessError(`Cannot write to the temporary folder ${tmpdir}. Free some space in it.`);
  }
}

/** Everything that must hold before a connection is opened. */
async function prepare({ command, fleet, host, node, state, user }: Request) {
  try {
    requireHub(state);
    if (command.length > 0 && !command.join(' ').trim()) {
      throw new AccessError('The command after -- is empty. Leave out -- to open a session.');
    }
    const login = declareLogin(readFleet(fleet), node, user);
    const strict = await strictFor(host);
    return { ...login, log: openLog(host.tmpdir), strict };
  } catch (error) {
    if (error instanceof AccessError) {
      throw new AccessError(`Refused, and nothing was sent to ${node}. ${error.message}`);
    }
    throw error;
  }
}

/** Runs ssh on this command's own streams. What it logged is null when ssh did not start. */
async function runSsh(
  { command, host, signal }: Request,
  { account, address, log, strict }: Awaited<ReturnType<typeof prepare>>,
) {
  try {
    const result = await host.spawn(
      'ssh',
      [
        ...options({ RequestTTY: command.length > 0 ? 'no' : 'auto' }),
        ...foreground,
        ...strict,
        '-E',
        log.path,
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
      return { code: 255 as const, logged: null };
    }
    // An ssh that a signal ended here gave no status of its own.
    const code = !result.signal && isStatus(result.code) ? result.code : 255;
    return { code, logged: readFileSync(log.descriptor, 'utf8') };
  } finally {
    closeSync(log.descriptor);
    rmSync(log.folder, { force: true, recursive: true });
  }
}

/** Opens one SSH session, or runs one command, and gives the status to exit with. */
export async function openSession(request: Request): Promise<ExitCode> {
  const { command, node, out, signal, state } = request;
  const login = await prepare(request);
  const startedAt = now();
  const { code, logged } = await runSsh(request, login);
  const after = logged === null ? null : afterLogin(logged);
  if (after === null) {
    if (!signal.aborted) {
      const problem =
        logged === null
          ? 'Cannot start ssh on this machine.'
          : loginProblem(node, login.address, login.account, logged);
      await out.error(`SSH did not log in to ${node}, so nothing ran. ${problem}`);
    }
    return 255;
  }
  const exitStatus = signal.aborted ? interruption(signal) : code;
  const problem = exitStatus === 255 ? sessionProblem(node, after) : null;
  if (problem !== null) {
    await out.error(problem);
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
