import { chmodSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { shellQuote } from './quote.js';

// Test support: stand-in `ssh` and `sudo` programs that the transport's tests put first on the
// `PATH`. The stand-in `ssh` records its arguments and environment, checks the machine's host key
// against the known-hosts file it is given, logs in through the askpass program or a key file, and
// runs each session's command locally with `sh -c`. The stand-in `sudo` records its arguments,
// environment, and input's first line, and runs the command as the same account.

/** How the stand-ins behave. */
export type StandInSettings = {
  /** The keys the stand-in machine offers, each `<type> <base64>`. */
  offeredKeys: readonly string[];
  /** The password the machine and its sudo accept. */
  password: string;
  /** Whether the stand-in sudo asks for no password. */
  passwordlessSudo?: boolean;
  /** Script a fixed response instead of running a session locally. */
  reply?: { code: number; stdout: string; delayMs?: number };
  /** The login account's home, as a session's `HOME`; unset when omitted. */
  home?: string;
  /** The login account's umask, which each session starts with, such as 0o002; the test's own when omitted. */
  umask?: number;
  /**
   * A file each password the askpass program answered is added to, a line each, so a test can tell
   * which password the Hub offered; none is kept when omitted.
   */
  answers?: string;
};

/** One recorded run of a stand-in. */
export type StandInRecord = {
  program: 'askpass' | 'ssh' | 'sudo';
  argv: string[];
  env: Record<string, string>;
};

/** Stand-ins in a folder: the folder to put first on `PATH`, and what they recorded. */
export type StandIns = {
  bin: string;
  records: () => StandInRecord[];
};

const sshSource = String.raw`
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const settings = JSON.parse(readFileSync(process.env.STAND_IN_SETTINGS ?? SETTINGS_PATH, 'utf8'));
const argv = process.argv.slice(2);
const record = (program, args, env) =>
  writeFileSync(
    join(settings.log, program + '-' + Date.now() + '-' + Math.random().toString(16).slice(2) + '.json'),
    JSON.stringify({ program, argv: args, env }),
  );
record('ssh', argv, { ...process.env });

const options = new Map();
let request, master = false, rest = [];
let port = '22';
for (let i = 0; i < argv.length; i++) {
  const word = argv[i];
  if (word === '-o') {
    const [name, ...value] = argv[++i].split('=');
    options.set(name.toLowerCase(), value.join('='));
  } else if (word === '-F' || word === '-l') {
    i++;
  } else if (word === '-p') {
    port = argv[++i];
  } else if (word === '-O') {
    request = argv[++i];
  } else if (word === '-N') {
    master = true;
  } else if (word === '-T') {
  } else if (word === '--') {
    rest = argv.slice(i + 1);
    break;
  } else {
    process.stderr.write('stand-in ssh: unknown argument ' + word + '\n');
    process.exit(255);
  }
}
const [destination, ...command] = rest;
const unquote = (value) => value.replace(/^"(.*)"$/s, '$1').replaceAll('%%', '%');
const control = join(process.cwd(), options.get('controlpath'));
const ending = control + '.exit';

if (request === 'exit') {
  writeFileSync(ending, '');
  process.exit(0);
}
if (!master) {
  if (!existsSync(control)) {
    process.stderr.write('Control socket connect(' + control + '): No such file or directory\n');
    process.stderr.write('Permission denied (none).\n');
    process.exit(255);
  }
  if (settings.reply) {
    if (settings.reply.delayMs) {
      process.on('SIGTERM', () => {});
      writeFileSync(join(process.cwd(), 'waiting'), '');
      await Bun.sleep(settings.reply.delayMs);
    }
    await Bun.write(Bun.stdout, settings.reply.stdout);
    process.exit(settings.reply.code);
  }
  if (settings.umask !== undefined) {
    process.umask(settings.umask);
  }
  const child = Bun.spawn(['sh', '-c', command.join(' ')], {
    env: settings.home === undefined ? process.env : { ...process.env, HOME: settings.home },
    stdin: 'inherit',
    stdout: 'inherit',
    stderr: 'inherit',
  });
  process.exit(await child.exited);
}

const name = port === '22' ? destination : '[' + destination + ']:' + port;
const trusted = readFileSync(unquote(options.get('userknownhostsfile')), 'utf8')
  .split('\n')
  .map((line) => line.trim().split(/\s+/))
  .filter((fields) => fields.length >= 3 && fields[0].split(',').includes(name))
  .map((fields) => fields[1] + ' ' + fields[2]);
if (!settings.offeredKeys.some((key) => trusted.includes(key))) {
  process.stderr.write('Host key verification failed.\n');
  process.exit(255);
}
if (options.get('preferredauthentications') === 'publickey') {
  if (!existsSync(unquote(options.get('identityfile')))) {
    process.stderr.write('Permission denied (publickey).\n');
    process.exit(255);
  }
} else {
  const prompt = 'user@' + destination + "'s password: ";
  record('askpass', [process.env.SSH_ASKPASS, prompt], { ...process.env });
  const asked = Bun.spawn([process.env.SSH_ASKPASS, prompt], { stdout: 'pipe', stderr: 'inherit' });
  const answer = await new Response(asked.stdout).text();
  if (settings.answers) {
    appendFileSync(settings.answers, answer);
  }
  if (answer !== settings.password + '\n') {
    process.stderr.write('Permission denied, please try again.\nuser@' + destination + ': Permission denied (publickey,password).\n');
    process.exit(255);
  }
}
writeFileSync(control, '');
const stop = () => {
  rmSync(control, { force: true });
  rmSync(ending, { force: true });
  process.exit(0);
};
process.on('SIGTERM', stop);
// It ends when asked to, and when its folder is gone, as after a test that failed part way.
while (!existsSync(ending) && existsSync(process.cwd())) {
  await Bun.sleep(20);
}
stop();
`;

function sudoSource(log: string, password: string, passwordless: boolean): string {
  return String.raw`#!/bin/sh
record=${shellQuote(log)}/sudo-$$-$(date +%s)
{
  for word in "$@"; do printf '%s' "$word" | base64 | tr -d '\n'; echo; done
  echo ---
  env
} > "$record"
reads=no
while [ $# -gt 0 ]; do
  case $1 in
    -S) reads=yes ;;
    -n|-k|-H) ;;
    -p|-u) shift ;;
    --) shift; break ;;
    *) break ;;
  esac
  shift
done
if [ $reads = yes ]; then
  IFS= read -r line
  [ "$line" = ${shellQuote(password)} ] || { echo 'Sorry, try again.' >&2; exit 1; }
elif [ ${passwordless ? 'yes' : 'no'} != yes ]; then
  echo 'sudo: a password is required' >&2
  exit 1
fi
exec "$@"
`;
}

function readSudoRecord(path: string): StandInRecord {
  const [words = '', env = ''] = readFileSync(path, 'utf8').split('---\n');
  return {
    argv: words
      .split('\n')
      .filter((line) => line !== '')
      .map((line) => Buffer.from(line, 'base64').toString()),
    env: Object.fromEntries(
      env
        .split('\n')
        .filter((line) => line.includes('='))
        .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]),
    ),
    program: 'sudo',
  };
}

function isStringRecord(value: unknown): value is Record<string, string> {
  return (
    typeof value === 'object' &&
    value !== null &&
    Object.values(value).every((entry) => typeof entry === 'string')
  );
}

/** A record the stand-in `ssh` wrote as JSON. */
function parsedRecord(text: string): StandInRecord {
  const value: unknown = JSON.parse(text);
  if (
    typeof value === 'object' &&
    value !== null &&
    'program' in value &&
    (value.program === 'ssh' || value.program === 'askpass') &&
    'argv' in value &&
    Array.isArray(value.argv) &&
    value.argv.every((word) => typeof word === 'string') &&
    'env' in value &&
    isStringRecord(value.env)
  ) {
    return { argv: value.argv, env: value.env, program: value.program };
  }
  throw new Error(`The stand-in wrote a record that is not one: ${text}`);
}

/** Writes the stand-ins into `folder`. `bun` is the Bun program that runs the stand-in `ssh`. */
export function writeStandIns(folder: string, settings: StandInSettings, bun: string): StandIns {
  const bin = join(folder, 'bin');
  const log = join(folder, 'log');
  mkdirSync(bin, { recursive: true });
  mkdirSync(log, { recursive: true });
  const settingsPath = join(folder, 'settings.json');
  writeFileSync(settingsPath, JSON.stringify({ ...settings, log }));
  const ssh = join(bin, 'ssh');
  writeFileSync(
    ssh,
    `#!${bun}\nconst SETTINGS_PATH = ${JSON.stringify(settingsPath)};\n${sshSource}`,
  );
  chmodSync(ssh, 0o755);
  const sudo = join(bin, 'sudo');
  writeFileSync(sudo, sudoSource(log, settings.password, settings.passwordlessSudo === true));
  chmodSync(sudo, 0o755);
  return {
    bin,
    records: () =>
      readdirSync(log)
        .toSorted()
        .map((entry) =>
          entry.startsWith('sudo-')
            ? readSudoRecord(join(log, entry))
            : parsedRecord(readFileSync(join(log, entry), 'utf8')),
        ),
  };
}
