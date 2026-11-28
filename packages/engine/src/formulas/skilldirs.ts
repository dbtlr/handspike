import type { HarnessAdapter } from '../harness/adapter.js';
import { adapters } from '../harness/index.js';

/** Where the skills CLI keeps the one copy of a global skill, home-relative (ADR-0021). */
export const sharedSkillsDir = '~/.agents/skills';

/**
 * The skills CLI agents that read the shared folder as well as their own, as the Codex and OpenCode
 * adapters capture it. Their copy of a CLI skill may be in either.
 */
const sharedReaders: ReadonlySet<string> = new Set(['codex', 'opencode']);

/** How the skills CLI names each agent in `skills list --json`, by the agent's `--agent` name. */
const cliLabels: Readonly<Record<string, string>> = {
  'claude-code': 'Claude Code',
  codex: 'Codex',
  opencode: 'OpenCode',
  grok: 'Grok Build',
  antigravity: 'Antigravity',
};

/** The adapter of a skills CLI agent, or undefined for a name no adapter holds. */
export const adapterOfAgent = (skillsAgent: string): HarnessAdapter | undefined =>
  adapters.find((a) => a.skillsAgent === skillsAgent);

/** The name the skills CLI lists the agent under, or undefined when handspike does not know it. */
export const cliLabel = (skillsAgent: string): string | undefined => cliLabels[skillsAgent];

/** The folders where a harness finds the skills the skills CLI installed for it, home-relative. */
export const agentSkillDirs = (adapter: HarnessAdapter): string[] => [
  adapter.ownSkillsDir,
  ...(sharedReaders.has(adapter.skillsAgent) ? [sharedSkillsDir] : []),
];

/** Every folder a skill of the same name could be in, whichever harness reads it, home-relative. */
export const everySkillsDir: readonly string[] = [
  ...new Set([sharedSkillsDir, ...adapters.map((a) => a.ownSkillsDir)]),
];
