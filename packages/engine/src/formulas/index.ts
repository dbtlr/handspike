import type { Formula } from '../formula/formula.js';
import { filesFile, filesLink } from './files.js';
import { handspikeBinary } from './handspike.js';
import { jobFormula } from './jobs.js';
import { packageFormula } from './packages.js';
import { scriptStep } from './scripts.js';
import { settingsKey } from './settings.js';
import { updateFormula } from './updates.js';

/** The formulas handspike itself supplies, by name (ADR-0032). */
export const builtInFormulas: ReadonlyMap<string, Formula> = new Map(
  [
    filesFile,
    filesLink,
    handspikeBinary,
    settingsKey,
    scriptStep,
    packageFormula,
    jobFormula,
    updateFormula,
  ].map((f): [string, Formula] => [f.name, f as Formula]),
);

// Why each formula HSPK-92 removed was retired: the core carries out primitives and lanes, never a
// fleet's policy for one tool (ADR-0047).
const toolPolicy = "handspike's core no longer carries out a tool's policy (ADR-0047)";

/**
 * The formulas handspike's core retired on purpose, by name, each with why (ADR-0032). The Agent
 * stops checking a thing one of them reached and reports that it lost coverage, keeping what it
 * kept and changing nothing on the Node. A formula missing from both this and `builtInFormulas`
 * is unknown, not retired: the Agent keeps reporting its things as it does for a version it lost.
 * A name is never reused for a new formula, and never named both here and in `builtInFormulas`.
 */
export const retiredFormulas: ReadonlyMap<string, string> = new Map(
  [
    'brew.cask',
    'brew.formula',
    'brew.tap',
    'git.config',
    'harness.entry',
    'installer.tool',
    'mise.dir-tools',
    'mise.tool',
    'mise.trust',
    'skills.cli-skill',
    'skills.folder',
    'skills.latest',
    't3.project',
    'workspace.clone',
  ].map((name): [string, string] => [name, toolPolicy]),
);
