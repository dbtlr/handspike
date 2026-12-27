import { createHash } from 'node:crypto';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type { Host } from '@loomcli/core';

import { attached } from './client.js';
import { parsePublicKey } from './keys.js';

/** The file that names a key, and the socket of the agent when only an agent can use the key. */
export type Identity = { agent: string | null; file: string };
/** What a login test needs: each key it can use, and ssh settings for each account. */
export type Identities = {
  keys: ReadonlyMap<string, Identity>;
  settings: ReadonlyMap<string, string>;
};
type Settings = { account: string; address: string; lines: string[] };
type Request = {
  accounts: readonly string[];
  address: string;
  /** The host key algorithm of the connection that is already open, or null when it is unknown. */
  hostKeyAlgorithm: string | null;
};
type Machine = Pick<Host, 'env' | 'home' | 'spawn' | 'uid'>;

const timeout = 20_000;

const valuesOf = ({ lines }: Settings, name: string) =>
  lines.flatMap((line) => (line.startsWith(`${name} `) ? [line.slice(name.length + 1)] : []));

async function answer(
  host: Machine,
  program: string,
  args: string[],
  env: Machine['env'] = host.env,
) {
  const result = await host.spawn(program, args, {
    env,
    signal: AbortSignal.timeout(timeout),
    stderr: 'ignore',
  }).exited;
  return result.kind === 'exited' && result.code === 0 ? result.stdout.text.split('\n') : [];
}

// `ssh -G` prints these settings as they were written. The tokens are the ones that ssh_config(5)
// lists for IdentityFile and IdentityAgent.
async function expander(host: Machine, settings: Settings): Promise<(path: string) => string> {
  const { account, address } = settings;
  const [[hostname = ''], [user = '']] = await Promise.all([
    answer(host, 'hostname', []),
    answer(host, 'id', ['-un']),
  ]);
  const first = (name: string) => valuesOf(settings, name)[0] ?? '';
  const target = first('hostname');
  const port = first('port');
  const jump = first('proxyjump');
  const tokens: Record<string, string> = {
    '%': '%',
    C: createHash('sha1').update([hostname, target, port, account, jump].join('')).digest('hex'),
    L: hostname.split('.')[0] ?? '',
    d: host.home,
    h: target,
    i: String(host.uid ?? ''),
    j: jump,
    k: first('hostkeyalias') || address,
    l: hostname,
    n: address,
    p: port,
    r: account,
    u: user,
  };
  return (path) =>
    path
      .replace(/^~(?=\/)/u, host.home)
      .replaceAll(/\$\{(\w+)\}/gu, (_, name: string) => host.env[name] ?? '')
      .replaceAll(/%(.)/gu, (whole, token: string) => tokens[token] ?? whole);
}

/** Reads a key that a test may use. A security key waits for a touch, so it never runs unattended. */
function usable(line: string) {
  const key = parsePublicKey(line);
  return key && !key.type.startsWith('sk-') ? key : null;
}

// Settings that name other keys, or that the test's own command line decides.
const dropped =
  /^(?:addkeystoagent|certificatefile|controlmaster|controlpath|controlpersist|dynamicforward|host|identitiesonly|identityfile|localcommand|localforward|remotecommand|remoteforward|sendenv|setenv|user) /u;
const paths = /^(?:globalknownhostsfile|identityagent|revokedhostkeys|userknownhostsfile) /u;

/**
 * The operator's settings for one account, resolved and without any identity. ssh offers every
 * configured key whatever its command line asks for, so a test of one key needs settings that name
 * no other.
 */
function withoutIdentities({ lines }: Settings, hostKeyAlgorithm: string | null): string {
  const kept = lines.flatMap((line) => {
    if (!line || dropped.test(line)) {
      return [];
    }
    const at = line.indexOf(' ');
    const [name, value] = [line.slice(0, at), line.slice(at + 1)];
    if (name === 'proxyjump') {
      // ssh would hand this file to the jump host's own connection, which needs its identities.
      const hops = value.split(',');
      const last = hops.pop() ?? '';
      const via = hops.length ? `-J '${hops.join(',')}' ` : '';
      const url = last.startsWith('ssh://') ? last : `ssh://${last}`;
      return [`proxycommand ssh -o BatchMode=yes ${via}-W '[%h]:%p' '${url}'`];
    }
    if (name === 'hostkeyalgorithms' && hostKeyAlgorithm !== null) {
      // In a list it was given ssh no longer prefers the types that known_hosts trusts. So the one
      // that was trusted before comes first, and the rest stay for a server that lacks it.
      return [`${name} ${[...new Set([hostKeyAlgorithm, ...value.split(',')])].join(',')}`];
    }
    if (paths.test(line)) {
      // ssh prints a list of paths without quotes, so only the start of a path tells them apart.
      const quoted = value.split(/ (?=[/~$%])/u).map((path) => `"${path}"`);
      return [`${name} ${quoted.join(' ')}`];
    }
    return [line];
  });
  // An older ssh may print a setting that it does not read back.
  return ['IgnoreUnknown *', ...kept, ''].join('\n');
}

/** Finds the keys that ssh on this machine can use for these accounts without asking anyone. */
export async function findIdentities(
  host: Machine,
  folder: string,
  { accounts, address, hostKeyAlgorithm }: Request,
): Promise<Identities> {
  const resolved = await Promise.all(
    [...new Set(accounts)].map(async (account): Promise<Settings> => {
      const lines = await answer(host, 'ssh', ['-G', ...attached, '-l', account, '--', address]);
      return { account, address, lines };
    }),
  );
  const settings = new Map<string, string>();
  const agents = new Set<string>();
  const files = new Set<string>();
  for (const [index, entry] of resolved.entries()) {
    const path = join(folder, `settings-${String(index)}`);
    writeFileSync(path, withoutIdentities(entry, hostKeyAlgorithm), { mode: 0o600 });
    settings.set(entry.account, path);
    // Accounts can differ through Match blocks, so each one is asked about.
    // eslint-disable-next-line no-await-in-loop
    const expand = await expander(host, entry);
    const [agent = 'SSH_AUTH_SOCK'] = valuesOf(entry, 'identityagent');
    if (agent === 'SSH_AUTH_SOCK') {
      agents.add(host.env.SSH_AUTH_SOCK ?? '');
    } else if (agent !== 'none') {
      agents.add(agent.startsWith('$') ? (host.env[agent.slice(1)] ?? '') : expand(agent));
    }
    for (const file of valuesOf(entry, 'identityfile').map(expand)) {
      if (existsSync(file)) {
        files.add(file);
      }
    }
  }

  const keys = new Map<string, Identity>();
  const held = await Promise.all(
    [...agents].filter(Boolean).map(async (agent) => {
      const lines = await answer(host, 'ssh-add', ['-L'], { ...host.env, SSH_AUTH_SOCK: agent });
      return { agent, lines };
    }),
  );
  for (const { agent, lines } of held) {
    for (const line of lines) {
      const key = usable(line);
      if (key) {
        const file = join(folder, `key-${String(keys.size)}.pub`);
        writeFileSync(file, `${key.id}\n`, { mode: 0o600 });
        keys.set(key.id, { agent, file });
      }
    }
  }
  await Promise.all(
    [...files].map(async (file) => {
      // An empty passphrase opens only a key that has none, so this never asks for one.
      const [line = ''] = await answer(host, 'ssh-keygen', ['-y', '-P', '', '-f', file]);
      const key = usable(line);
      if (key) {
        keys.set(key.id, { agent: null, file });
      }
    }),
  );
  return { keys, settings };
}
