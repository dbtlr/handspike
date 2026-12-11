import type { Formula } from '../formula/formula.js';
import { filesFile } from './files.js';
import { handspikeBinary } from './handspike.js';
import { settingsKey } from './settings.js';

/** The formulas handspike itself supplies, by name (ADR-0032). */
export const builtInFormulas: ReadonlyMap<string, Formula> = new Map(
  [filesFile, handspikeBinary, settingsKey].map((f): [string, Formula] => [f.name, f as Formula]),
);
