import type { Formula } from '../formula/formula.js';
import { brewCask, brewFormula, brewTap } from './brew.js';
import { hqOperation } from './bridge.js';
import { filesFile } from './files.js';
import { gitConfig } from './git.js';
import { handspikeBinary } from './handspike.js';
import { harnessEntry } from './harness.js';
import { installerTool } from './installer.js';
import { miseDirTools, miseTrust } from './mise-dir.js';
import { miseTool } from './mise.js';
import { settingsKey } from './settings.js';
import { skillsFormulas } from './skills.js';
import { t3Project } from './t3.js';
import { workspaceClone } from './workspace.js';

/** The formulas handspike itself supplies, by name (ADR-0032). */
export const builtInFormulas: ReadonlyMap<string, Formula> = new Map(
  [
    brewCask,
    brewFormula,
    brewTap,
    filesFile,
    gitConfig,
    handspikeBinary,
    harnessEntry,
    installerTool,
    miseTool,
    miseTrust,
    miseDirTools,
    settingsKey,
    ...skillsFormulas,
    t3Project,
    workspaceClone,
    hqOperation,
  ].map((f): [string, Formula] => [f.name, f as Formula]),
);
