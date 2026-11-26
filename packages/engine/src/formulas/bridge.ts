import { z } from 'zod';

import { describe, operationKey, operationOrder } from '../apply/ops.js';
import type { Operation as HqOperation } from '../apply/ops.js';
import { applyOperation } from '../apply/run.js';
import { sha256 } from '../capture/files.js';
import { resolvePath } from '../executor/executor.js';
import type { FormulaContext, Formula } from '../formula/formula.js';

/** The operations each run has applied through the bridge, by operation key, for its verify. */
const appliedIn = new WeakMap<FormulaContext, Set<string>>();

const hqInputs = z.custom<HqOperation>(
  (value) =>
    typeof value === 'object' &&
    value !== null &&
    operationOrder.includes((value as { kind?: unknown }).kind as HqOperation['kind']),
  { message: 'not one of hq operations' },
);

/** The kinds whose skip by hq means the desired state already holds. */
const skipHolds: ReadonlySet<HqOperation['kind']> = new Set(['remove-skill', 'git-clone']);

/**
 * Transitional: runs one of hq's old operations (apply/ops.ts) with hq's own code, so the
 * planners not yet ported to formulas run through `runOperations`. It runs no real probe, check,
 * or verify: the probe always finds a known shape, and the check holds only once this run has
 * applied that operation, so verify passes after hq's code reports it done. hq's failed is a
 * failed apply, and so is its skipped, except where the skip means the state holds: a skill
 * already gone, and a clone whose dir is already a folder. hq skips a clone for anything at its
 * dir, so a skipped clone completes only when its dir, followed through links as hq's original
 * `existsSync` did, is a folder. HSPK-55 ports the remaining planners to formulas and removes it.
 */
export const hqOperation: Formula<HqOperation, { applied: boolean }> = {
  name: 'hq.operation',
  version: 1,
  privilege: 'user',
  inputs: hqInputs,
  // The kind and a hash of hq's operation key: unique and stable like the key, but an id is
  // recorded unredacted, and the key of most kinds is the whole operation, file contents included.
  subject: (op) => `${op.kind}:${sha256(operationKey(op)).slice(0, 16)}`,
  describe,
  probe: async (ctx, op) => ({
    known: true,
    found: { applied: appliedIn.get(ctx)?.has(operationKey(op)) === true },
  }),
  check: (_op, found) => found.applied,
  async apply(ctx, op) {
    const result = await applyOperation({ executor: ctx.executor, backup: ctx }, op);
    if (result.status === 'failed' || (result.status === 'skipped' && !skipHolds.has(op.kind))) {
      return { ok: false, detail: result.detail };
    }
    if (result.status === 'skipped' && op.kind === 'git-clone') {
      const at = await ctx.executor.stat(resolvePath(ctx.executor, op.dir), { follow: true });
      if (at?.type !== 'directory') {
        return {
          ok: false,
          detail: `${op.dir}: ${at === null ? 'a link to nothing' : `a ${at.type}`} is there, not a folder to clone into`,
        };
      }
    }
    const applied = appliedIn.get(ctx) ?? new Set<string>();
    applied.add(operationKey(op));
    appliedIn.set(ctx, applied);
    return {
      ok: true,
      detail: result.status === 'skipped' ? `skipped: ${result.detail}` : result.detail,
    };
  },
};
