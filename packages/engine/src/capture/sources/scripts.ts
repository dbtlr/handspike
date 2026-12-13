import { z } from 'zod';

import type { KeptThing } from '../../formula/drift.js';
import { scriptStep, scriptThing } from '../../formulas/scripts.js';
import { recordedScript } from '../../layers/scripts.js';
import type { CaptureOutcome } from '../types.js';

const observation = z.strictObject({
  thing: z.string(),
  verifiedIn: z.string().optional(),
  digest: z.string().regex(/^[0-9a-f]{64}$/u),
  status: z.enum(['settled', 'drifted', 'unchecked', 'unrecognized']),
});
export const scriptData = z.object({
  steps: z.array(observation),
  markers: z.array(z.string()).optional(),
});
export type ScriptObservation = z.output<typeof observation>;

/** Reuse the Agent's checks. A capture scope must never carry executable code. */
export function captureScripts(
  rows: readonly (KeptThing & { drift?: { outcome: 'drifted' | 'unchecked' | 'unrecognized' } })[],
  verified: readonly ScriptObservation[],
  failed: ReadonlySet<string>,
): CaptureOutcome {
  const steps: ScriptObservation[] = [...verified];
  const markers: string[] = [];
  for (const row of rows) {
    if (row.formula !== scriptStep.name || row.formulaVersion !== scriptStep.version) {
      continue;
    }
    // A refused check has no stored digest. Its marker outlives the proof for this run.
    if (row.recorded === null) {
      markers.push(row.thing);
      continue;
    }
    const step = recordedScript.parse(row.recorded);
    if (scriptThing(step.name) !== row.thing) {
      throw new Error('the check names another script');
    }
    steps.push({
      thing: row.thing,
      digest: step.digest,
      status: failed.has(row.thing) ? 'unchecked' : (row.drift?.outcome ?? 'settled'),
    });
  }
  if (!steps.length && !markers.length) {
    return { provider: 'scripts', status: 'absent', summary: 'no script checks' };
  }
  return {
    provider: 'scripts',
    status: 'captured',
    data: markers.length ? { steps, markers } : { steps },
    summary: `${steps.length} script checks${markers.length ? `, ${markers.length} unchecked` : ''}`,
  };
}
