import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { nodeName } from '@handspike/api/connection.js';
import { takeExclusiveLock } from '@handspike/service/exclusive-lock.js';
import { savePrivate } from '@handspike/service/private-file.js';
import { z } from 'zod';

import { AccessError } from './declaration.js';

const text = z.string();
const optionalText = text.nullable();
const login = z.enum(['works', 'refused', 'no-answer', 'not-tested']);
export type Login = z.infer<typeof login>;

const step = z.strictObject({
  account: text,
  action: z.enum(['add', 'manage', 'remove', 'forget']).nullable(),
  device: text,
  fingerprint: text,
});
export type Step = z.infer<typeof step>;

const result = step.extend({
  login: login.nullable(),
  outcome: z.enum(['verified', 'undone', 'failed', 'uncertain', 'unattempted']),
});
export const attempt = z.strictObject({
  at: z.iso.datetime(),
  blocked: z.array(z.strictObject({ account: text, reason: text })),
  kind: z.literal('apply'),
  node: nodeName,
  outcome: z.enum(['verified', 'partial', 'failed', 'uncertain', 'stale']),
  planId: z.uuid(),
  reason: text.optional(),
  steps: z.array(result),
});
export type Attempt = z.infer<typeof attempt>;

const accountPlan = z.strictObject({
  account: text,
  blocked: text.nullable(),
  steps: z.array(step),
  unmanaged: z.array(
    z.strictObject({ comment: text, fingerprint: optionalText, type: optionalText }),
  ),
  warnings: z.array(text),
});
export type AccountPlan = z.infer<typeof accountPlan>;

export const plan = z.strictObject({
  accounts: z.array(accountPlan),
  address: text,
  at: z.iso.datetime(),
  connectAs: text,
  default: text,
  hostKey: text,
  kind: z.literal('plan'),
  last: attempt.nullable(),
  node: nodeName,
  planId: z.uuid().nullable(),
});
export type Plan = z.infer<typeof plan>;

const heldKey = z.strictObject({
  device: text,
  login: login.nullable(),
  // A possible key came from an add that ended without proof either way.
  state: z.enum(['managed', 'possible']),
});
const held = z.record(text, z.record(text, heldKey));
/** The keys on record, by account and then by key id. */
export type Held = z.infer<typeof held>;

const nodeRecord = z.strictObject({
  held,
  last: attempt.nullable(),
  // Digests of the declaration, and of everything the plan was worked out from.
  pending: z.strictObject({ basis: text, declared: text, plan }).nullable(),
});
export type NodeRecord = z.infer<typeof nodeRecord>;
const records = z.record(nodeName, nodeRecord);

const file = 'access.json';

/** Refuses a directory that is not the private one of an existing Hub. */
export function requireHub(dir: string) {
  let usable = false;
  try {
    const info = lstatSync(dir);
    usable =
      info.isDirectory() && !(info.mode & 0o077) && lstatSync(join(dir, 'identity.json')).isFile();
  } catch {
    /* Reported below with the way to fix it. */
  }
  if (!usable) {
    throw new AccessError('Use the private directory (mode 0700) of an existing Hub for --state.');
  }
}

/** Opens the access record of a Hub directory for one plan or apply at a time. */
export function openRecord(dir: string) {
  requireHub(dir);
  const lock = takeExclusiveLock(join(dir, 'access.lock'));
  if (!lock) {
    throw new AccessError('Another access command is running. Try again after it finishes.');
  }
  try {
    const path = join(dir, file);
    const parsed = records.safeParse(
      existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {},
    );
    if (!parsed.success) {
      throw new AccessError(`Cannot read ${file} in the Hub directory. Restore it from a backup.`);
    }
    const nodes = new Map(Object.entries(parsed.data));
    return {
      close: lock.release,
      find: (planId: string) =>
        [...nodes].find(([, value]) => value.pending?.plan.planId === planId)?.[0],
      get: (node: string): NodeRecord => nodes.get(node) ?? { held: {}, last: null, pending: null },
      set(node: string, value: NodeRecord) {
        nodes.set(node, value);
        savePrivate(dir, file, JSON.stringify(Object.fromEntries(nodes)));
      },
    };
  } catch (error) {
    lock.release();
    throw error;
  }
}
export type AccessRecord = ReturnType<typeof openRecord>;
