import { processHandle } from '@loomcli/core';
import { expect, test } from 'vite-plus/test';

import { shellCommand, shellQuote } from './quote.js';

const awkward = [
  'plain',
  'two words',
  "it's",
  '"double"',
  '$HOME and `id` and $(id)',
  'line one\nline two',
  '',
  String.raw`back\slash`,
  '*?[a]~',
  "''",
];

/** The words `sh -c` hands a program after splitting the line, one per line of base64. */
async function wordsThroughShell(line: string): Promise<string[]> {
  const script = String.raw`for word in "$@"; do printf '%s' "$word" | base64; done`;
  const answer = await processHandle().spawn(
    '/bin/sh',
    ['-c', `${shellCommand(['/bin/sh', '-c', script, 'sh'])} ${line}`],
    { cwd: '/', env: { PATH: '/usr/bin:/bin' } },
  ).exited;
  if (answer.kind !== 'exited') {
    throw new Error('sh did not run');
  }
  return answer.stdout.text
    .split('\n')
    .filter((encoded) => encoded !== '')
    .map((encoded) => Buffer.from(encoded, 'base64').toString());
}

test('a quoted line reaches the program as the very words it was made from', async () => {
  // An empty word prints nothing, so it shows as a missing line: count the words separately.
  const words = await wordsThroughShell(shellCommand(awkward));
  expect(words).toEqual(awkward.filter((word) => word !== ''));
});

test('an empty word stays a word', async () => {
  const answer = await processHandle().spawn(
    '/bin/sh',
    ['-c', shellCommand(['/bin/sh', '-c', 'echo $#', 'sh', '', 'x', ''])],
    { cwd: '/', env: { PATH: '/usr/bin:/bin' } },
  ).exited;
  expect(answer.kind === 'exited' && answer.stdout.text).toBe('3\n');
});

test('a single quote closes, escapes, and reopens the quoting', () => {
  expect(shellQuote("it's")).toBe(String.raw`'it'\''s'`);
});
