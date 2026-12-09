import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { parse } from 'yaml';
import { z } from 'zod';

import { hashFiles } from '../capture/files.js';
import { entries, isDir, readTree } from '../fleet/disk.js';
import { InvalidFleetFileError } from '../fleet/repo.js';
import { fleetName, operatingSystems } from '../fleet/schema.js';
import type { Host } from '../fleet/schema.js';
import type { HarnessAdapter } from '../harness/adapter.js';
import { adapters } from '../harness/index.js';

/**
 * Agent instructions this repo owns (ADR-0023): `agents/rules/*.md`, compiled into each
 * harness's instructions file, and `agents/skills/<name>/`, installed into each harness's
 * skills folder. A `targets` block in the front matter limits where one applies.
 */

/** Every name a harness answers to in `targets.harnesses`: handspike's own and its skills CLI agent. */
const harnessAliases = adapters.flatMap((a) => [a.name, a.skillsAgent]);

/** Where a rule or skill applies. Each key narrows; a key's values are alternatives. Absent means everywhere. */
const targetsSchema = z.strictObject({
  harnesses: z.array(z.enum(harnessAliases as [string, ...string[]])).optional(),
  os: z.array(z.enum(operatingSystems)).optional(),
  hosts: z.array(fleetName).optional(),
  roles: z.array(fleetName).optional(),
  tags: z.array(fleetName).optional(),
});

export type Targets = z.output<typeof targetsSchema>;

export type Rule = {
  /** Repo-relative path: `agents/rules/10-model.md`. */
  path: string;
  order: number;
  targets: Targets;
  /** The rule's text without its front matter. */
  body: string;
};

export type Skill = {
  name: string;
  path: string;
  targets: Targets;
  /** Every file to install, by path inside the skill folder. SKILL.md has `targets` removed. */
  files: Map<string, Buffer>;
};

export type AgentContent = {
  rules: Rule[];
  skills: Skill[];
};

const FRONT = /^---\n([\s\S]*?)\n---\n?/;

/** A file's front matter, parsed, and the text after it. */
function splitFrontMatter(
  text: string,
  path: string,
): { meta: Record<string, unknown>; body: string; front: string | null } {
  const match = FRONT.exec(text);
  if (match === null) {
    return { meta: {}, body: text, front: null };
  }
  let meta: unknown;
  try {
    meta = parse(match[1] ?? '') ?? {};
  } catch (error) {
    throw new InvalidFleetFileError(path, [
      error instanceof Error ? error.message : 'front matter is not valid YAML',
    ]);
  }
  if (meta === null || typeof meta !== 'object' || Array.isArray(meta)) {
    throw new InvalidFleetFileError(path, ['front matter must be a mapping']);
  }
  return {
    meta: meta as Record<string, unknown>,
    body: text.slice(match[0].length),
    front: match[1] ?? '',
  };
}

function parseTargets(value: unknown, path: string): Targets {
  const parsed = targetsSchema.safeParse(value ?? {});
  if (!parsed.success) {
    throw new InvalidFleetFileError(
      path,
      parsed.error.issues.map((i) => `targets.${i.path.join('.') || '(root)'}: ${i.message}`),
    );
  }
  return parsed.data;
}

/** Front matter text with its `targets:` block removed, so the installed SKILL.md carries only what harnesses read. */
function withoutTargets(front: string): string {
  const kept: string[] = [];
  let skipping = false;
  for (const line of front.split('\n')) {
    if (line.startsWith('targets:')) {
      skipping = true;
    } else if (skipping && !/^\s/.test(line)) {
      skipping = false;
    }
    if (!skipping) {
      kept.push(line);
    }
  }
  return kept.join('\n');
}

async function loadRules(repo: string): Promise<Rule[]> {
  const dir = join(repo, 'agents', 'rules');
  const rules: Rule[] = [];
  for (const name of (await entries(dir)).filter((n) => n.endsWith('.md'))) {
    const path = `agents/rules/${name}`;
    const { meta, body } = splitFrontMatter(await readFile(join(dir, name), 'utf8'), path);
    const order = Number(meta.order);
    if (meta.order === undefined || !Number.isFinite(order)) {
      throw new InvalidFleetFileError(path, ['order: a number is required']);
    }
    const unknown = Object.keys(meta).filter((k) => k !== 'order' && k !== 'targets');
    if (unknown.length > 0) {
      throw new InvalidFleetFileError(path, [`unknown front matter keys: ${unknown.join(', ')}`]);
    }
    rules.push({ path, order, targets: parseTargets(meta.targets, path), body: body.trim() });
  }
  // Order first; the file name settles ties so the result never depends on the filesystem.
  return rules.toSorted((a, b) => a.order - b.order || a.path.localeCompare(b.path));
}

async function loadSkills(repo: string): Promise<Skill[]> {
  const dir = join(repo, 'agents', 'skills');
  const skills: Skill[] = [];
  for (const name of await entries(dir)) {
    const folder = join(dir, name);
    if (!isDir(folder)) {
      continue;
    }
    const path = `agents/skills/${name}/SKILL.md`;
    const files = await readTree(folder);
    for (const file of files.keys()) {
      if (file.split('/').pop() === '.DS_Store') {
        files.delete(file);
      }
    }
    const skillMd = files.get('SKILL.md');
    if (skillMd === undefined) {
      throw new InvalidFleetFileError(path, ['every skill folder needs a SKILL.md']);
    }
    const { meta, body, front } = splitFrontMatter(skillMd.toString('utf8'), path);
    if (meta.name !== undefined && meta.name !== name) {
      throw new InvalidFleetFileError(path, [
        // oxlint-disable-next-line typescript/no-base-to-string -- a YAML scalar
        `name: "${String(meta.name)}" must match its folder, "${name}"`,
      ]);
    }
    if (front !== null && meta.targets !== undefined) {
      files.set('SKILL.md', Buffer.from(`---\n${withoutTargets(front)}\n---\n${body}`));
    }
    skills.push({ name, path, targets: parseTargets(meta.targets, path), files });
  }
  return skills;
}

/** Everything under `agents/`. A repo without the folder has no rules and no skills. */
export async function loadAgentContent(repo: string): Promise<AgentContent> {
  return { rules: await loadRules(repo), skills: await loadSkills(repo) };
}

/** True when a target block admits this host and harness. */
export function targets(t: Targets, host: Host, adapter: HarnessAdapter): boolean {
  return (
    (t.harnesses === undefined ||
      t.harnesses.includes(adapter.name) ||
      t.harnesses.includes(adapter.skillsAgent)) &&
    (t.os === undefined || t.os.includes(host.os)) &&
    (t.hosts === undefined || t.hosts.includes(host.name)) &&
    (t.roles === undefined || t.roles.some((role) => host.roles.includes(role))) &&
    (t.tags === undefined || t.tags.some((tag) => host.tags.includes(tag)))
  );
}

export const rulesFor = (content: AgentContent, host: Host, adapter: HarnessAdapter): Rule[] =>
  content.rules.filter((r) => targets(r.targets, host, adapter));

export const skillsFor = (content: AgentContent, host: Host, adapter: HarnessAdapter): Skill[] =>
  content.skills.filter((s) => targets(s.targets, host, adapter));

/** The instructions file for one harness: its rules in order, a blank line apart. Null when no rule applies. */
export function compileInstructions(
  content: AgentContent,
  host: Host,
  adapter: HarnessAdapter,
): string | null {
  const rules = rulesFor(content, host, adapter);
  return rules.length === 0 ? null : `${rules.map((r) => r.body).join('\n\n')}\n`;
}

/** The hash capture records for an installed copy of this skill. */
export const skillHash = (skill: Skill): string => hashFiles(skill.files);
