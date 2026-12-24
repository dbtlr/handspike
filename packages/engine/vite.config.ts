import { testTimeoutMs } from '@handspike/testing/timeout.js';
import { defineConfig } from 'vite-plus';

export default defineConfig({ test: { testTimeout: testTimeoutMs } });
