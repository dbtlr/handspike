import { expect, test } from 'vite-plus/test';

import { canonicalJson } from './json.js';
import type { JsonValue } from './json.js';

test('keys are sorted at every depth, so key order never changes the text', () => {
  const built: JsonValue = { a: 1, b: { c: [1, 2], d: null } };
  const parsed: JsonValue = JSON.parse('{"a":1,"b":{"c":[1,2],"d":null}}');
  expect(canonicalJson(built)).toBe('{"a":1,"b":{"c":[1,2],"d":null}}');
  expect(canonicalJson(parsed)).toBe(canonicalJson(built));
});

test('an array keeps its order', () => {
  expect(canonicalJson([2, 1])).not.toBe(canonicalJson([1, 2]));
});

// An array with a holes at indexes 0 and 1.
function holey(): number[] {
  const items: number[] = [];
  items[2] = 1;
  return items;
}

test('a value JSON cannot carry exactly is a TypeError that names where it is', () => {
  class Thing {
    x = 1;
  }
  for (const bad of [
    Number.NaN,
    Number.POSITIVE_INFINITY,
    undefined,
    () => 1,
    new Thing(),
    new Date(),
    -0,
    holey(),
  ]) {
    expect(() => canonicalJson({ v: bad })).toThrow(TypeError);
  }
  expect(() => canonicalJson({ a: [Number.NaN] }, 'state')).toThrow(/state\.a\[0\]/);
});

test('keys built out of order are written sorted, at every depth', () => {
  // The keys are inserted in reverse order on purpose.
  // oxlint-disable-next-line eslint/sort-keys
  expect(canonicalJson({ b: 1, a: { d: 2, c: 3 } })).toBe('{"a":{"c":3,"d":2},"b":1}');
});

test('an object with no prototype is written as JSON, like a plain one', () => {
  const bare: Record<string, number> = Object.create(null);
  bare.b = 1;
  bare.a = 2;
  expect(canonicalJson({ bare })).toBe('{"bare":{"a":2,"b":1}}');
});
