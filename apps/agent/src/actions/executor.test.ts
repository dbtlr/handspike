import { answerSchema, helloSchema } from '@handspike/engine/executor/remote/protocol.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { mockProcess } from '@loomcli/testing';
import { expect, test } from 'vite-plus/test';

import Package from '../../package.json' with { type: 'json' };
import { agent } from '../application.js';

const run = async (stdin: string) => {
  const home = makeScratchDirectory('agent-executor');
  const mock = mockProcess({ argv: ['executor'], env: { HOME: home }, stdin });
  const code = await agent.run({ process: mock });
  return { code, home, lines: mock.stdout.text.split('\n').filter((line) => line !== ''), mock };
};

test('executor sends hello with the Agent version and home, answers each call, and exits 0 when stdin ends', async () => {
  const home = makeScratchDirectory('agent-executor-home');
  const mock = mockProcess({
    argv: ['executor'],
    env: { HOME: home },
    stdin: `${JSON.stringify({ id: 0, method: 'list', path: home })}\n`,
  });
  expect(await agent.run({ process: mock })).toBe(0);
  const [hello, answer, ...rest] = mock.stdout.text.split('\n');
  expect(helloSchema.parse(JSON.parse(hello ?? ''))).toEqual({
    home,
    kind: 'hello',
    version: Package.version,
  });
  expect(answerSchema.parse(JSON.parse(answer ?? ''))).toEqual({ id: 0, ok: true, value: [] });
  expect(rest).toEqual(['']);
  expect(mock.stderr.text).toBe('');
});

test('a password-like line before the protocol fails the session and is never echoed', async () => {
  const { code, lines, mock } = await run('correct horse battery staple\n');
  expect(code).not.toBe(0);
  expect(lines).toHaveLength(1);
  expect(helloSchema.safeParse(JSON.parse(lines[0] ?? '')).success).toBe(true);
  expect(mock.stdout.text).not.toContain('horse');
  expect(mock.stderr.text).not.toContain('horse');
  expect(mock.stderr.text).toContain('not a call of the executor protocol');
});

test('a call with a field the protocol does not know fails the session and is never echoed', async () => {
  const { code, lines, mock } = await run(
    `${JSON.stringify({ id: 0, method: 'list', path: '/', token: 'secret-value' })}\n`,
  );
  expect(code).not.toBe(0);
  expect(lines).toHaveLength(1);
  expect(mock.stdout.text).not.toContain('secret-value');
  expect(mock.stderr.text).not.toContain('secret-value');
});
