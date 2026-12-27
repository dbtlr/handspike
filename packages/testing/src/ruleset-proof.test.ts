import { expect, test } from 'vite-plus/test';

// Temporary: proves that GitHub refuses to merge while `verify` fails. Removed before the merge.
test('fails on purpose', () => {
  expect(true).toBe(false);
});
