import type { Formula } from '../formula/formula.js';
import { filesFile, filesLink, filesRetire } from './files.js';
import { handspikeBinary } from './handspike.js';
import { jobFormula } from './jobs.js';
import { packageFormula } from './packages.js';
import { procedureDown, procedureStep } from './procedures.js';
import { scriptMove, scriptOutputs, scriptStep } from './scripts.js';
import { settingsKey } from './settings.js';
import { updateFormula } from './updates.js';

/** The formulas handspike itself supplies, by name. */
export const builtInFormulas: ReadonlyMap<string, Formula> = new Map(
  [
    filesFile,
    filesLink,
    filesRetire,
    handspikeBinary,
    settingsKey,
    scriptStep,
    scriptOutputs,
    scriptMove,
    procedureStep,
    procedureDown,
    packageFormula,
    jobFormula,
    updateFormula,
  ].map((f): [string, Formula] => [f.name, f as Formula]),
);

// Fleet recipes own tool-specific choices. Keep the reason visible when reporting lost coverage.
const toolPolicy = "handspike's core no longer carries out a tool's policy";

/**
 * The formulas handspike's core retired on purpose, by name, each with why. The Agent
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
