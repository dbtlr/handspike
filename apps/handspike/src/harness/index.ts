import type { HarnessAdapter } from './adapter.js';
import { antigravity } from './antigravity.js';
import { claude } from './claude.js';
import { codex } from './codex.js';
import { grok } from './grok.js';
import { opencode } from './opencode.js';

/** Every harness handspike knows. Adding a harness is one adapter here (ADR-0018). */
export const adapters: readonly HarnessAdapter[] = [claude, codex, opencode, grok, antigravity];
