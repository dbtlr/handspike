import { isDeepStrictEqual } from 'node:util';

import { z } from 'zod';

import { isTable } from '../capture/home.js';
import { declaredPath } from '../executor/path.js';

export const keyLocation = z.strictObject({
  path: z
    .string()
    .startsWith('~/')
    .refine((path) => {
      try {
        return declaredPath(path) === path;
      } catch {
        return false;
      }
    }, 'expected a normalized destination under ~/'),
  format: z.enum(['json', 'toml', 'yaml']),
  key: z
    .array(
      z
        .string()
        .min(1)
        .refine(
          (name) => !['__proto__', 'prototype', 'constructor'].includes(name),
          'a name that reaches an object prototype',
        ),
    )
    .min(1),
});
export type KeyLocation = z.infer<typeof keyLocation>;

// JSON validators may drop prototype-named properties. Refuse a value that cannot
// travel unchanged before it can turn an enforced map into a partial replacement.
const json = z.json();
const settingValue = z.custom<z.infer<typeof json>>((value) => {
  const parsed = json.safeParse(value);
  return parsed.success && isDeepStrictEqual(parsed.data, value);
}, 'expected a JSON value that survives validation unchanged');

export const keyFields = keyLocation.extend({
  hold: z.enum(['enforce', 'default', 'contain']),
  value: settingValue,
});

export const declaredKey = keyFields.refine(
  ({ hold, value }) => hold !== 'contain' || Array.isArray(value) || isTable(value),
  'contain needs a map or list',
);
export type DeclaredKey = z.infer<typeof declaredKey>;

export const settingsInputs = z.union([
  declaredKey,
  keyFields.omit({ hold: true }),
  keyLocation.extend({ withdraw: z.literal(true), preserve: z.literal(true).optional() }),
]);
export type SettingsOperation = z.infer<typeof settingsInputs>;
export type SettingsInputs = Omit<DeclaredKey, 'hold'> & { hold?: DeclaredKey['hold'] };

export const subject = ({ path, key }: KeyLocation) => JSON.stringify([path, key]);
export const keyVersion = 3;
