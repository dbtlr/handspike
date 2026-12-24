import { defineConfig } from 'vite-plus';

import { testTimeoutMs } from './src/timeout.ts';

export default defineConfig({ test: { testTimeout: testTimeoutMs } });
