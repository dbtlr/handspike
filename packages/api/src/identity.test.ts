import { expect, test } from 'vite-plus/test';

import {
  attemptIdentitySchema,
  instanceIdentitySchema,
  logIdentitySchema,
  newAttemptIdentity,
  newInstanceIdentity,
  newLogIdentity,
  nodeIdentitySchema,
} from './identity.js';

const schemas = [
  ['instance', instanceIdentitySchema, newInstanceIdentity],
  ['log', logIdentitySchema, newLogIdentity],
  ['attempt', attemptIdentitySchema, newAttemptIdentity],
] as const;

test.each(schemas)(
  'a new %s identity is a lower-case UUID, new each time',
  (_name, schema, make) => {
    const first = make();
    expect(first).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u);
    expect(schema.parse(first)).toBe(first);
    expect(make()).not.toBe(first);
  },
);

test.each(schemas)(
  'a %s identity refuses upper or mixed case, anything around it, and anything but a UUID',
  (_name, schema) => {
    for (const value of [
      '0B3F7C52-6A3E-4C1E-9D55-2F0F6A1B8C4D',
      '0b3f7c52-6a3E-4c1e-9d55-2f0f6a1b8c4d',
      '0b3f7c52-6a3e-4c1e-9d55-2f0f6a1b8c4d0',
      '0b3f7c52-6a3e-4c1e-9d55-2f0f6a1b8c4d\n',
      'x0b3f7c52-6a3e-4c1e-9d55-2f0f6a1b8c4d',
      '0b3f7c526a3e4c1e9d552f0f6a1b8c4d',
      '{0b3f7c52-6a3e-4c1e-9d55-2f0f6a1b8c4d}',
      'node-a',
      '',
    ]) {
      expect(schema.safeParse(value).success).toBe(false);
    }
  },
);

test.each(['node-a', 'a', '0', 'web-01', 'a'.repeat(63)])('%j is a Node identity', (text) => {
  expect(nodeIdentitySchema.parse(text)).toBe(text);
});

test.each(['', 'Node-a', '-a', 'a-', 'a.b', 'a_b', 'a b', 'a'.repeat(64), 'node-a\n'])(
  '%j is not a Node identity',
  (text) => {
    expect(nodeIdentitySchema.safeParse(text).success).toBe(false);
  },
);
