import type { HarnessAdapter } from '../harness/adapter.js';
import { adapters } from '../harness/index.js';

/** Where the skills CLI keeps the shared copy of a global skill, home-relative (ADR-0021). */
export const sharedSkillsDir = '~/.agents/skills';

/**
 * How the skills CLI (1.9.0) treats each adapter's agent globally, by its `--agent` name: the name
 * `skills list --json` gives it, and its global skills folder, home-relative. Codex and OpenCode
 * read the shared copy directly; the CLI writes nothing for them in their own folders. When the
 * agents an add names share one project skills folder, as any one agent does, the CLI copies: it
 * writes a real folder where each agent reads, with no shared copy unless one of them reads it.
 * Otherwise it writes the shared copy and links each other agent's global folder to it. Its
 * `remove -g -a <agent>` deletes the skill's entry in that folder, so for Codex, whose global
 * folder is the shared one, it clears nothing in `~/.codex/skills`.
 */
const cliAgents: Readonly<
  Record<string, { label: string; globalDir: string; readsShared: boolean }>
> = {
  'claude-code': { label: 'Claude Code', globalDir: '~/.claude/skills', readsShared: false },
  codex: { label: 'Codex', globalDir: sharedSkillsDir, readsShared: true },
  opencode: { label: 'OpenCode', globalDir: '~/.config/opencode/skills', readsShared: true },
  grok: { label: 'Grok Build', globalDir: '~/.grok/skills', readsShared: false },
  antigravity: {
    label: 'Antigravity',
    globalDir: '~/.gemini/config/skills',
    readsShared: false,
  },
};

/** The `--agent` names a removal names, one for each adapter, so it clears only their folders. */
export const removalAgents: readonly string[] = adapters.map((a) => a.skillsAgent);

/**
 * The folders whose entry of a skill's name `skills remove -g` clears when it names
 * `removalAgents`, home-relative: each agent's global folder, and the shared copy, which the CLI
 * keeps while another agent it finds installed still uses it.
 */
export const clearedByRemoval: readonly string[] = [
  ...new Set([sharedSkillsDir, ...removalAgents.flatMap((a) => cliAgents[a]?.globalDir ?? [])]),
];

/**
 * The folder where the CLI writes an agent's copy of a skill, or a link to the shared one,
 * home-relative: the shared folder for an agent that reads it, else the agent's global folder.
 * Undefined for a name handspike does not know.
 */
export const cliInstallDir = (skillsAgent: string): string | undefined => {
  const agent = cliAgents[skillsAgent];
  return agent === undefined ? undefined : agent.readsShared ? sharedSkillsDir : agent.globalDir;
};

/**
 * The global folders where the CLI writes a real copy with no shared one, home-relative: those of
 * the agents that do not read the shared copy, when an add names them alone.
 */
export const loneCopyDirs: readonly string[] = Object.values(cliAgents)
  .filter((a) => !a.readsShared)
  .map((a) => a.globalDir);

/** The adapter of a skills CLI agent, or undefined for a name no adapter holds. */
export const adapterOfAgent = (skillsAgent: string): HarnessAdapter | undefined =>
  adapters.find((a) => a.skillsAgent === skillsAgent);

/** The name the skills CLI lists the agent under, or undefined when handspike does not know it. */
export const cliLabel = (skillsAgent: string): string | undefined => cliAgents[skillsAgent]?.label;

/** Every name the skills CLI lists an agent handspike knows under. */
export const knownLabels: ReadonlySet<string> = new Set(
  Object.values(cliAgents).map((a) => a.label),
);

/** The folders where a harness finds the skills the skills CLI installed for it, home-relative. */
export const agentSkillDirs = (adapter: HarnessAdapter): string[] => [
  adapter.ownSkillsDir,
  ...(cliAgents[adapter.skillsAgent]?.readsShared === true ? [sharedSkillsDir] : []),
];

/** Each harness's own skills folder, where handspike installs the skills of agents/skills. */
export const harnessSkillsDirs: readonly string[] = [
  ...new Set(adapters.map((a) => a.ownSkillsDir)),
];

/** Every folder a skill of the same name could be in, whichever harness reads it, home-relative. */
export const everySkillsDir: readonly string[] = [
  ...new Set([sharedSkillsDir, ...harnessSkillsDirs]),
];
