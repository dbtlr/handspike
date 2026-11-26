import { assertAssembles, mockProcess } from '@loomcli/testing';
import { expect, test } from 'vite-plus/test';

import { hub } from './application.js';

// Keep this test. It is the check that the whole application assembles, so a fault only the
// assembled application reveals fails CI rather than the operator's first run.
test('the application assembles', () => {
  assertAssembles(hub);
});

test('serve says the Hub service is not built yet, and fails', async () => {
  const mock = mockProcess({ argv: ['serve'] });
  expect(await hub.run({ process: mock })).toBe(1);
  expect(mock.stderr.text).toContain('The Hub service is not built yet.');
});
