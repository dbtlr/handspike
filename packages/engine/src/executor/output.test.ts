import { expect, test } from 'vite-plus/test';

import { errorLines } from './output.js';

test('a failure reports its error line, not the rollback printed after it', () => {
  expect(
    errorLines({
      code: 1,
      stdout: '==> Installing\n',
      stderr: 'Error: permission denied @ apply2files\n==> Purging files\n==> Done\n',
    }),
  ).toBe('Error: permission denied @ apply2files');
});

test('a failure with no error line reports its last three lines, or its exit code', () => {
  expect(errorLines({ code: 2, stdout: 'a\nb\n', stderr: 'c\nd\n' })).toBe('d / a / b');
  expect(errorLines({ code: 3, stdout: '', stderr: '' })).toBe('exit 3');
});
