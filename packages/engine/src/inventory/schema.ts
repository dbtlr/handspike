import { z } from 'zod';

import { declaredPath } from '../executor/path.js';
import { permissionSchema } from './permissions.js';

const text = z.string().refine((value) => value.isWellFormed() && !value.includes('\0'));
export const factNameSchema = text.refine((name) => {
  if (['git', 'homebrew', 'xcode-tools'].includes(name)) {
    return true;
  }
  if (/^program:[A-Za-z0-9_+@.-]{1,255}$/u.test(name)) {
    return !['program:.', 'program:..'].includes(name);
  }
  if (!name.startsWith('writable:') || Buffer.byteLength(name) > 1024 || /[\r\n]/u.test(name)) {
    return false;
  }
  const path = name.slice('writable:'.length);
  try {
    return declaredPath(path) === path;
  } catch {
    return false;
  }
}, 'expected git, homebrew, xcode-tools, program:NAME or writable:PATH');

// The SSH command must fit as one argument after POSIX quoting.
export const needsFactsSchema = z
  .array(factNameSchema)
  .max(128)
  .refine(
    (facts) => Buffer.byteLength(JSON.stringify(facts)) <= 16384,
    'inventory checks exceed 16 KiB',
  );

// Inventory travels separately so a large software list cannot prevent state-shift log delivery.
export const maxInventoryBytes = 16 * 1024 * 1024;
const answer = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('yes') }),
  z.strictObject({ status: z.literal('no') }),
  z.strictObject({ status: z.literal('unknown'), reason: text.min(1) }),
]);

export const inventorySchema = z.strictObject({
  collectedAt: z.iso.datetime({ precision: 3 }),
  platform: text.min(1),
  release: text,
  architecture: text,
  cpu: text,
  cores: z.int().positive().nullable(),
  memoryBytes: z.int().nonnegative().nullable(),
  account: text.min(1),
  groups: z.array(text),
  disks: z.array(
    z.strictObject({ mount: text.min(1), totalKiB: z.int().nonnegative(), availableKiB: z.int() }),
  ),
  locations: z.array(
    z.strictObject({ path: text.min(1), status: z.enum(['read', 'absent', 'unknown']) }),
  ),
  software: z.array(
    z.strictObject({ path: text.min(1), kind: z.enum(['executable', 'application', 'directory']) }),
  ),
  /** Whether the account may run every command as root without a password, when the Hub asks. */
  fullPasswordlessSudo: permissionSchema.optional(),
  passwordlessSudo: z.record(z.string().regex(/^[a-f0-9]{64}$/u), permissionSchema).optional(),
  facts: z.record(factNameSchema, answer),
  issues: z.array(text),
});
export type Inventory = z.infer<typeof inventorySchema>;
