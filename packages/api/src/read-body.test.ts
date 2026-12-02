import { expect, test } from 'vite-plus/test';
import { z } from 'zod';

import { readBody } from './read-body.js';

const schema = z.strictObject({
  items: z.array(z.strictObject({ name: z.string() })),
  value: z.json().optional(),
});
const read = (text: string) => readBody(text, schema, 'The call', 'the Agent');

test('a body the schema accepts is read', () => {
  expect(read('{"items":[{"name":"a"}]}')).toEqual({
    kind: 'read',
    value: { items: [{ name: 'a' }] },
  });
});

test.each([
  ['not JSON', '{', 'The body is not JSON.'],
  ['a whole body that is not valid', '"secret"', 'The call is missing or not valid.'],
  [
    'a field not valid',
    '{"items":[{"name":"secret"},{"name":1}]}',
    '`items[1].name` is missing or not valid.',
  ],
  [
    'a field the reader does not know',
    '{"items":[{"name":"a","secret":1}]}',
    '`items[0]` holds a field the Agent does not know.',
  ],
])('a body with %s is malformed, naming the field and no value', (_why, text, detail) => {
  expect(read(text)).toEqual({ detail, kind: 'malformed' });
});

test('the reader is named in the detail of a field it does not know', () => {
  expect(readBody('{"items":[],"x":1}', schema, 'The report', 'the Hub')).toEqual({
    detail: 'The report holds a field the Hub does not know.',
    kind: 'malformed',
  });
});

test('a body nested too deep to check is malformed, not thrown', () => {
  const deep = `{"items":[],"value":${'['.repeat(20_000)}${']'.repeat(20_000)}}`;
  expect(read(deep)).toEqual({ detail: 'The call is missing or not valid.', kind: 'malformed' });
});
