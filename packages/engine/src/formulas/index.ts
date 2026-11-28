import type { Formula } from '../formula/formula.js';
import { hqOperation } from './bridge.js';
import { filesFile } from './files.js';
import { gitConfig } from './git.js';
import { installerTool } from './installer.js';
import { miseTool } from './mise.js';

/** The formulas handspike itself supplies, by name (ADR-0032). */
export const builtInFormulas: ReadonlyMap<string, Formula> = new Map(
  [filesFile, gitConfig, installerTool, miseTool, hqOperation].map((f): [string, Formula] => [
    f.name,
    f as Formula,
  ]),
);
