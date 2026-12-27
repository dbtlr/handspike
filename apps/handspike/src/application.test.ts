import { assertAssembles } from '@loomcli/testing';
import { test } from 'vite-plus/test';

import { handspike } from './application.js';

// Keep this test. It is the check that the whole application assembles, so a fault only the
// assembled application reveals fails CI rather than the operator's first run.
test('the application assembles', () => {
  assertAssembles(handspike);
});
