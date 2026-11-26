import { expect, test } from 'vite-plus/test';

import { parseArgs, UsageError } from './cli.ts';

test('parseArgs reads up with repeated --only, and status and down alone', () => {
  expect(parseArgs(['up'])).toEqual({ command: 'up', only: [] });
  expect(parseArgs(['up', '--only', 'macos', '--only', 'linux'])).toEqual({
    command: 'up',
    only: ['macos', 'linux'],
  });
  expect(parseArgs(['status'])).toEqual({ command: 'status' });
  expect(parseArgs(['down'])).toEqual({ command: 'down' });
});

test('parseArgs rejects an unknown kind, a stray option, and extra arguments', () => {
  expect(() => parseArgs(['up', '--only', 'windows'])).toThrow(UsageError);
  expect(() => parseArgs(['up', '--only'])).toThrow(UsageError);
  expect(() => parseArgs(['up', '--fast'])).toThrow(UsageError);
  expect(() => parseArgs(['down', 'now'])).toThrow(UsageError);
  expect(() => parseArgs([])).toThrow(UsageError);
});
