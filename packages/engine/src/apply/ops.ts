import { stableJson } from '../state/store.js';

/**
 * The operations an agent performs on its own host. The controller derives them from a plan and
 * sends them as JSON; the agent runs them in `operationOrder` and reports each result. This is
 * hq's controller and agent, which ADR-0001 replaces; see docs/decisions/README.md.
 * They are typed, never shell text, so the agent runs exactly what the plan showed.
 */
export type Operation =
  /** Replace an owned file. Skipped if the file changed since the plan saw it. */
  | {
      kind: 'write-file';
      /** Home-relative: `~/.zshrc`. */
      path: string;
      content: string;
      /** The hash the plan saw, or null when the plan saw no file. */
      expectSha256: string | null;
      /** Syntax-check the content with this shell before writing. */
      check?: 'zsh' | 'bash';
      /** Permission bits to set, such as 0o755 for a script. Absent keeps the file's own, or 0o644 for a new one. */
      mode?: number;
    }
  /**
   * Copy a build from the controller into place, replacing it atomically. Used for handspike's own binary,
   * which is rebuilt from the repo, so the copy it replaces is not backed up. Skipped when the
   * source no longer has the hash the plan saw. Local only until remote delivery arrives in a later phase.
   */
  | { kind: 'install-file'; path: string; source: string; sha256: string; mode: number }
  | { kind: 'mise-install'; tools: string[] }
  | { kind: 'mise-upgrade'; tools: string[] }
  /** `url` clones the tap from a repo not named `homebrew-<name>`. */
  | { kind: 'brew-tap'; tap: string; url?: string }
  | { kind: 'brew-install'; formulae: string[] }
  | { kind: 'brew-upgrade'; formulae: string[] }
  | { kind: 'brew-cask'; cask: string; adopt: boolean }
  /** `skills add <source> --skill <skill> -g -a <agent>…`, through mise so the CLI is the managed one. */
  | { kind: 'skills-add'; source: string; skill: string; agents: string[] }
  /** `skills remove <skill> -g -y`: drop a skills CLI copy that a repo skill replaces (ADR-0023). */
  | { kind: 'skills-remove'; skill: string }
  /** `skills update -g -y`: every global skill to its source's latest. */
  | { kind: 'skills-update' }
  /** Install a tool with its vendor's installer script, a fixed command handspike owns: a harness, or mise itself. */
  | { kind: 'install-script'; tool: string; command: string }
  /** `git config --global --replace-all <key> <value>` for each declared key; the rest of the config is kept (ADR-0024). */
  | { kind: 'git-config'; set: { key: string; value: string }[] }
  /**
   * Set declared keys in a file the harness shares with handspike; every other key is kept. This
   * is hq's shared-file rule, which ADR-0013 replaces (see docs/decisions/README.md).
   */
  | {
      kind: 'merge-settings';
      path: string;
      format: 'json' | 'toml';
      set: { key: string[]; value: unknown }[];
    }
  /**
   * Run the harness's own CLI: `claude plugin install …`, `codex mcp add …`. `launcher` runs it
   * through mise for a mise-installed harness, so one installed earlier in the same apply is found.
   */
  | { kind: 'harness-cli'; program: string; launcher: string[]; args: string[] }
  /** Clone a workspace; then, when it has a mise config and `trust` is set, trust it and install its tools. */
  | { kind: 'git-clone'; remote: string; dir: string; branch: string | null; trust: boolean }
  /** Trust the mise config in a workspace (ADR-0022). */
  | { kind: 'mise-trust'; dir: string }
  /** Install the tools a workspace's mise config asks for. */
  | { kind: 'mise-install-dir'; dir: string }
  /** `t3 project add <dir> --title <title>`: make a workspace a T3 Code project. `program` is home-relative. */
  | { kind: 't3-project-add'; program: string; dir: string; title: string }
  /** Replace a skill folder handspike owns with the repo's copy. Files are base64 so they cross SSH intact. */
  | { kind: 'install-skill'; name: string; dir: string; files: Record<string, string> }
  /** Back up and delete a skill folder handspike installed whose skill agents/skills no longer gives this harness (ADR-0027). */
  | { kind: 'remove-skill'; name: string; dir: string };

/** Files first, so tools see their new configuration; then tools; then packages; then apps. */
export const operationOrder: readonly Operation['kind'][] = [
  'write-file',
  'install-file',
  'install-script',
  'mise-install',
  'mise-upgrade',
  // Before install-skill: removing a CLI skill clears every agent's folder of that name.
  'skills-remove',
  'skills-add',
  'skills-update',
  'install-skill',
  'remove-skill',
  'merge-settings',
  'git-config',
  'harness-cli',
  'brew-tap',
  'brew-install',
  'brew-upgrade',
  'git-clone',
  'mise-trust',
  'mise-install-dir',
  't3-project-add',
  'brew-cask',
];

/** The list-valued field of operations that batch, so several changes share one command. */
const batched = {
  'mise-install': 'tools',
  'mise-upgrade': 'tools',
  'brew-install': 'formulae',
  'brew-upgrade': 'formulae',
} as const;

/** A key that is equal for operations that are the same work, ignoring a batch's list. */
export function operationKey(op: Operation): string {
  if (op.kind === 'merge-settings') {
    return `${op.kind}:${op.path}`;
  }
  if (op.kind === 'git-config') {
    return op.kind;
  }
  // stableJson, so two copies of one operation whose keys arrive in another order are the same work.
  return op.kind in batched ? op.kind : stableJson(op);
}

/** Combines operations that are the same work, merging the lists of batched kinds, then orders them. */
export function mergeOperations(ops: readonly Operation[]): Operation[] {
  const merged = new Map<string, Operation>();
  for (const op of ops) {
    const key = operationKey(op);
    const prior = merged.get(key);
    if (prior === undefined) {
      merged.set(key, structuredClone(op));
    } else if (prior.kind === 'merge-settings' && op.kind === 'merge-settings') {
      prior.set.push(...op.set);
    } else if (prior.kind === 'git-config' && op.kind === 'git-config') {
      prior.set.push(...op.set);
    } else if (op.kind in batched) {
      const field = batched[op.kind as keyof typeof batched];
      const list = (prior as unknown as Record<string, string[]>)[field] ?? [];
      for (const item of (op as unknown as Record<string, string[]>)[field] ?? []) {
        if (!list.includes(item)) {
          list.push(item);
        }
      }
    }
  }
  return [...merged.values()].toSorted(
    (a, b) => operationOrder.indexOf(a.kind) - operationOrder.indexOf(b.kind),
  );
}

export function describe(op: Operation): string {
  switch (op.kind) {
    case 'write-file': {
      return `write ${op.path}`;
    }
    case 'install-file': {
      return `install ${op.path} from ${op.source}`;
    }
    case 'mise-install': {
      return `mise install ${op.tools.join(' ')}`;
    }
    case 'mise-upgrade': {
      return `mise upgrade ${op.tools.join(' ')}`;
    }
    case 'brew-tap': {
      return `brew tap ${op.tap}${op.url === undefined ? '' : ` ${op.url}`}`;
    }
    case 'brew-install': {
      return `brew install ${op.formulae.join(' ')}`;
    }
    case 'brew-upgrade': {
      return `brew upgrade ${op.formulae.join(' ')}`;
    }
    case 't3-project-add': {
      return `t3 project add ${op.dir} --title ${op.title}`;
    }
    case 'brew-cask': {
      return `brew install --cask${op.adopt ? ' --adopt' : ''} ${op.cask}`;
    }
    case 'skills-add': {
      return `skills add ${op.source} --skill ${op.skill} -g ${op.agents.map((a) => `-a ${a}`).join(' ')}`;
    }
    case 'skills-remove': {
      return `skills remove ${op.skill} -g`;
    }
    case 'skills-update': {
      return 'skills update -g';
    }
    case 'install-script': {
      return `install ${op.tool}: ${op.command}`;
    }
    case 'merge-settings': {
      return `set ${op.set.map((s) => s.key.join('.')).join(', ')} in ${op.path}`;
    }
    case 'git-config': {
      return `git config --global ${op.set.map((s) => s.key).join(', ')}`;
    }
    case 'harness-cli': {
      return [op.program, ...op.args.map((a) => (a.length > 60 ? `${a.slice(0, 57)}...` : a))].join(
        ' ',
      );
    }
    case 'install-skill': {
      return `install skill ${op.name} into ${op.dir}`;
    }
    case 'remove-skill': {
      return `remove skill ${op.name} from ${op.dir}`;
    }
    case 'git-clone': {
      return `git clone ${op.branch === null ? '' : `-b ${op.branch} `}${op.remote} ${op.dir}`;
    }
    case 'mise-trust': {
      return `mise trust in ${op.dir}`;
    }
    case 'mise-install-dir': {
      return `mise install in ${op.dir}`;
    }
  }
}

export type OperationResult = {
  operation: string;
  status: 'done' | 'failed' | 'skipped';
  detail: string;
};
