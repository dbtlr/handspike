import type { RunOperation } from '@handspike/api/run.js';
import { captureScripts } from '@handspike/engine/capture/sources/scripts.js';
import type { ScriptObservation } from '@handspike/engine/capture/sources/scripts.js';
import type { Kept } from '@handspike/engine/formula/drift.js';
import { scriptDigest, scriptStep } from '@handspike/engine/formulas/scripts.js';
import { scriptOperation } from '@handspike/engine/layers/scripts.js';

import type { KeptStore } from '../state/kept.js';

// Verified absence retires the check. Its digest proves completion to the Hub only
// for the run it is finishing. A later apply checks again, even after a restart.
export function scriptChecks(store: Pick<KeptStore, 'all'>) {
  let latest: string | undefined;
  const verified: ScriptObservation[] = [];
  const failed = new Set<string>();
  return {
    capture: (phase: 'run' | 'rechecked' | 'incomplete') => {
      if (phase === 'rechecked') {
        failed.clear();
      }
      const rows = store.all();
      if (phase === 'incomplete') {
        // A cancelled pass commits no results. The records are still readable, so the
        // Hub can plan a corrected check even when the old one always times out.
        for (const row of rows) {
          if (row.formula === scriptStep.name) {
            failed.add(row.thing);
          }
        }
      }
      return captureScripts(rows, verified, failed);
    },
    ended: (run: string, operation: RunOperation, kept: Kept) => {
      // A moved check is the same check: one a cancelled pass left unchecked stays unchecked.
      if (kept.kind === 'move') {
        if (failed.delete(kept.from)) {
          failed.add(kept.to);
        }
        return;
      }
      if (operation.formula !== scriptStep.name) {
        return;
      }
      if (run !== latest) {
        verified.length = 0;
        latest = run;
      }
      const thing = operation.id;
      if (kept.kind === 'none') {
        // An earlier settled check cannot stand in for a failed attempt.
        failed.add(thing);
        return;
      }
      failed.delete(thing);
      if (kept.kind === 'retire' || kept.kind === 'refused') {
        const step = scriptOperation.parse(operation.inputs);
        if ('retire' in step) {
          return;
        }
        const digest = scriptDigest(step);
        verified.push({ digest, status: 'settled', thing, verifiedIn: run });
      }
    },
  };
}
