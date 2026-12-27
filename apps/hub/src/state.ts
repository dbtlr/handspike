import { randomBytes } from 'node:crypto';
import {
  existsSync,
  linkSync,
  openSync,
  closeSync,
  unlinkSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
  renameSync,
} from 'node:fs';
import { join } from 'node:path';

import { nodeName, pairing } from '@handspike/api/connection.js';
import { takeExclusiveLock } from '@handspike/service/exclusive-lock.js';
import { makeTrustAnchor } from '@handspike/service/hub-identity.js';
import type { RunOpenssl } from '@handspike/service/hub-identity.js';
import { ConnectionError, operatorFile } from '@handspike/service/operator.js';
import { z } from 'zod';

const token = () => randomBytes(32).toString('hex');
const identitySchema = z.strictObject({
  certificate: z.string(),
  key: z.string(),
  operator: z.string().regex(/^[a-f0-9]{64}$/u),
});

function readPrivate<T>(path: string, schema: z.ZodType<T>): T {
  try {
    const info = lstatSync(path);
    if (info.isFile() && !(info.mode & 0o077)) {
      return schema.parse(JSON.parse(readFileSync(path, 'utf8')));
    }
  } catch {
    /* Avoid quoting invalid file contents. */
  }
  throw new ConnectionError(
    'Missing, invalid or non-private Hub state file. Check --state and file permissions.',
  );
}

export async function lockState(dir: string, run: RunOpenssl) {
  mkdirSync(dir, { mode: 0o700, recursive: true });
  const info = lstatSync(dir);
  if (!info.isDirectory() || info.mode & 0o077) {
    throw new ConnectionError('Use a private directory (mode 0700) for --state.');
  }
  const files = readdirSync(dir);
  if (files.length && !files.includes('identity.json')) {
    throw new ConnectionError('Use an empty directory for a new Hub.');
  }
  // Publish the identity exclusively before opening a lock file. A missing
  // OpenSSL installation must leave a new directory ready for another try.
  const path = join(dir, 'identity.json');
  const identity = files.length
    ? readPrivate(path, identitySchema)
    : { ...(await makeTrustAnchor(run)), operator: token() };
  if (!files.length) {
    writeFileSync(path, JSON.stringify(identity), { flag: 'wx', mode: 0o600 });
  }
  const lock = takeExclusiveLock(join(dir, 'hub.lock'));
  if (!lock) {
    throw new ConnectionError('This Hub is already running.');
  }
  return { identity, lock };
}

export function openState(dir: string, identity: z.infer<typeof identitySchema>) {
  const pairs = join(dir, 'pairings');
  const seen = join(dir, 'seen');
  for (const folder of [pairs, seen]) {
    mkdirSync(folder, { mode: 0o700, recursive: true });
    const info = lstatSync(folder);
    if (!info.isDirectory() || info.mode & 0o077) {
      throw new ConnectionError('Use private Hub subdirectories.');
    }
  }
  const address = join(dir, 'operator.json');
  const previous = existsSync(address) ? readPrivate(address, operatorFile) : undefined;
  if (
    previous &&
    (previous.anchor !== identity.certificate || previous.operator !== identity.operator)
  ) {
    throw new ConnectionError('The operator file does not match the Hub identity. Check --state.');
  }
  const members = new Map<string, { token: string; lastSeen: string | null }>();
  for (const file of readdirSync(pairs)) {
    const pair = readPrivate(join(pairs, file), pairing);
    if (
      file !== `${pair.node}.json` ||
      pair.origin !== previous?.origin ||
      pair.anchor !== identity.certificate
    ) {
      throw new ConnectionError('Pairing does not belong to this Hub.');
    }
    const stamp = join(seen, file);
    members.set(pair.node, {
      lastSeen: existsSync(stamp) ? readPrivate(stamp, z.iso.datetime()) : null,
      token: pair.token,
    });
  }
  return {
    contact(node: string) {
      const member = members.get(node);
      if (!member) {
        throw new Error('Unknown Node');
      }
      const at = new Date().toISOString();
      const temp = join(seen, `.${token()}`);
      writeFileSync(temp, JSON.stringify(at), { flag: 'wx', mode: 0o600 });
      renameSync(temp, join(seen, `${node}.json`));
      member.lastSeen = at;
    },
    identity,
    members,
    pair(name: string, origin: string) {
      const node = nodeName.parse(name);
      const value = { anchor: identity.certificate, node, origin, token: token() };
      // Startup reads every pairing. Publish only complete files, without
      // replacing an existing name even if it appeared after the last read.
      const temporary = join(seen, `.${token()}`);
      const fd = openSync(temporary, 'wx', 0o600);
      try {
        try {
          writeFileSync(fd, JSON.stringify(value));
        } finally {
          closeSync(fd);
        }
        linkSync(temporary, join(pairs, `${node}.json`));
        members.set(node, { lastSeen: null, token: value.token });
      } finally {
        unlinkSync(temporary);
      }
    },
    previous,
    publish(origin: string) {
      if (!previous) {
        writeFileSync(
          address,
          JSON.stringify({ anchor: identity.certificate, operator: identity.operator, origin }),
          { flag: 'wx', mode: 0o600 },
        );
      }
    },
  };
}
