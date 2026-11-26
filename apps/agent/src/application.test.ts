import { assertAssembles, mockProcess } from '@loomcli/testing';
import { expect, test } from 'vite-plus/test';

import { agent } from './application.js';

// Keep this test. It is the check that the whole application assembles, so a fault only the
// assembled application reveals fails CI rather than the operator's first run.
test('the application assembles', () => {
  assertAssembles(agent);
});

test('serve says the Agent service is not built yet, and fails', async () => {
  const mock = mockProcess({ argv: ['serve'] });
  expect(await agent.run({ process: mock })).toBe(1);
  expect(mock.stderr.text).toContain('The Agent service is not built yet.');
});
