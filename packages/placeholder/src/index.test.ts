import { expect, test } from 'vite-plus/test';

import { greet } from './index.ts';

test('greet names who it greets', () => {
  expect(greet('Ada')).toBe('Hello, Ada.');
});
