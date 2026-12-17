import type { Host } from '@loomcli/core';

import { AccessHoldError } from './administrator.js';
import { publicKey } from './recipe.js';

type KeyHost = Pick<Host, 'spawn'>;
type Device = { device: string; key: string; revoke?: boolean | undefined };
type Change = { device: string | null; fingerprint: string };
export const maxKeyFileBytes = 1024 * 1024;
const comment = /^[ \t]*(?:#|\r?\n|$)/u;

// OpenSSH identifies a key even with quoted options or another comment. Refuse an incomplete
// reading. ssh-keygen can skip a bad line and still exit successfully.
export async function fingerprints(host: KeyHost, lines: readonly string[]): Promise<string[]> {
  if (lines.length === 0) {
    return [];
  }
  const result = await host.spawn('ssh-keygen', ['-l', '-E', 'sha256', '-f', '-'], {
    input: `${lines.join('\n')}\n`,
  }).exited;
  const found =
    result.kind === 'exited' && result.code === 0
      ? result.stdout.text
          .trimEnd()
          .split('\n')
          .map((line) => /^\d+ (SHA256:[A-Za-z0-9+/]{43}) /u.exec(line)?.[1] ?? '')
      : [];
  if (found.length !== lines.length || found.includes('')) {
    throw new AccessHoldError(
      'Check each public key and authorized_keys line with ssh-keygen before planning again.',
    );
  }
  return found;
}

export async function identityFingerprint(host: KeyHost, keyFile: string): Promise<string> {
  const answer = await host.spawn('ssh-keygen', ['-y', '-P', '', '-f', keyFile]).exited;
  if (answer.kind !== 'exited' || answer.code !== 0) {
    throw new AccessHoldError('Choose a private, non-interactive SSH identity file on the Hub.');
  }
  const [fingerprint] = await fingerprints(host, [answer.stdout.text.trim()]);
  return fingerprint!;
}

export async function keyChanges(
  host: KeyHost,
  before: string,
  devices: readonly Device[],
  mode: 'additive' | 'exact' = 'additive',
) {
  const lines = before.match(/[^\n]*\n|[^\n]+$/gu) ?? [];
  const held = lines.filter((line) => !comment.test(line));
  if (held.some((line) => /cert-authority|-cert-v01@/iu.test(line))) {
    throw new AccessHoldError(
      'Leave SSH certificate policy with the operator and review authorized_keys manually.',
    );
  }
  if (before.includes('\0') || /\r(?!\n)/u.test(before)) {
    throw new AccessHoldError('Check authorized_keys for NUL bytes and unexpected line endings.');
  }
  const current = await fingerprints(host, held);
  const wanted = await fingerprints(
    host,
    devices.map(({ key }) => key),
  );
  if (new Set(wanted).size !== wanted.length) {
    throw new AccessHoldError(
      'Provide a distinct public key for each device, including revoked devices.',
    );
  }
  const add: Change[] = [];
  const remove: Change[] = [];
  const revoked = new Set<string>();
  const additions: string[] = [];
  for (const [index, { device, key, revoke }] of devices.entries()) {
    const fingerprint = wanted[index]!;
    if (revoke) {
      if (current.includes(fingerprint)) {
        revoked.add(fingerprint);
        remove.push({ device, fingerprint });
      }
    } else if (!current.includes(fingerprint)) {
      add.push({ device, fingerprint });
      additions.push(`${key} ${device}\n`);
    }
  }
  if (mode === 'exact') {
    for (const fingerprint of new Set(current)) {
      if (!wanted.includes(fingerprint)) {
        revoked.add(fingerprint);
        remove.push({ device: null, fingerprint });
      }
    }
  }
  let position = 0;
  let content = lines
    .filter((line) => comment.test(line) || !revoked.has(current[position++]!))
    .join('');
  if (additions.length > 0 && content && !content.endsWith('\n')) {
    content += '\n';
  }
  content += additions.join('');
  if (Buffer.byteLength(content) > maxKeyFileBytes) {
    throw new AccessHoldError(
      'The resulting authorized_keys would exceed the 1 MiB verification limit.',
    );
  }
  return {
    add,
    content,
    // ssh-keygen recognizes a key even if its options prevent login. A new key has no
    // proven login yet either. Only a retained, unrestricted key clears the warning.
    lastKey:
      remove.length > 0 &&
      !current.some(
        (fingerprint, index) => !revoked.has(fingerprint) && publicKey.test(held[index]!.trim()),
      ),
    remove,
    requested: devices.map(({ device, revoke }, index) => ({
      device,
      fingerprint: wanted[index]!,
      revoke: revoke === true,
    })),
  };
}
