import { testTimeoutMs } from '@handspike/testing/timeout.js';
import { defineConfig } from 'vite-plus';

export default defineConfig({
  test: {
    // These tests poll for the work of real child processes. Vitest's default of 1 second for a
    // poll fails correct tests when the machine is busy.
    expect: { poll: { timeout: 10_000 } },
    testTimeout: testTimeoutMs,
  },
});
