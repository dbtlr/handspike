import { expect, test } from 'vite-plus/test';

import { systemHost } from './host.ts';

test('an aborted signal kills the command it was given', async () => {
  const controller = new AbortController();
  const started = Date.now();
  setTimeout(() => controller.abort(), 50);

  const result = await systemHost.run(['sleep', '30'], { signal: controller.signal });

  expect(result.code).not.toBe(0);
  expect(Date.now() - started).toBeLessThan(5000);
});

test('run passes standard input and reports the exit code', async () => {
  const result = await systemHost.run(['sh', '-c', 'read -r line; echo "got $line"; exit 3'], {
    stdin: 'secret\n',
  });

  expect(result).toEqual({ code: 3, stderr: '', stdout: 'got secret\n' });
});
