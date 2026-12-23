import { z } from 'zod';

import { sha256 } from '../capture/files.js';
import { packageUpdateInterval } from '../fleet/schema.js';
import type { KeptThing } from '../formula/drift.js';
import type { Formula } from '../formula/formula.js';
import { aptElevation } from '../layers/packages.js';
import {
  aptOperation,
  aptPeer,
  brewItem,
  canAutoUpdate,
  miseItem,
  packageKey,
} from '../packages/schema.js';
import { stableJson } from '../settings/values.js';
import { packageFormula } from './packages.js';

const permission = { autoUpdate: z.literal(true) };
const approvedItem = z
  .discriminatedUnion('manager', [
    brewItem.safeExtend(permission),
    miseItem.safeExtend(permission),
    aptOperation.safeExtend(permission),
  ])
  .refine(canAutoUpdate);

export const updatePolicy = z
  .strictObject({
    intervalSeconds: packageUpdateInterval,
    itemFormulaVersion: z.int().positive(),
    aptElevation,
    items: z.array(approvedItem),
    /**
     * What an automatic apt upgrade may do to each declared apt package without a pin. A policy
     * from before this field has none, and then no apt package upgrades until the next apply.
     */
    aptPeers: z.array(aptPeer).optional(),
  })
  .refine(
    ({ items, itemFormulaVersion }) =>
      items.length === 0 || itemFormulaVersion === packageFormula.version,
    'package formula version changed',
  )
  .refine(({ items }) => new Set(items.map(packageKey)).size === items.length);
export type UpdatePolicy = z.infer<typeof updatePolicy>;
export const dailySeconds = 86400;
export const policyId = 'packages.updates:policy';

export function policyDigest(policy: UpdatePolicy) {
  return policy.items.length || policy.intervalSeconds !== dailySeconds
    ? sha256(stableJson(policy))
    : undefined;
}

function describe(policy: UpdatePolicy) {
  const items = policy.items.map((item) => {
    const extra =
      item.manager === 'apt'
        ? ` (apt elevation ${policy.aptElevation})`
        : item.manager === 'mise'
          ? ` (minimum release age ${item.options?.minimumReleaseAge ?? 'inherited'})`
          : item.greedy
            ? ' (greedy)'
            : '';
    return `${packageKey(item)} ${item.version}${extra}`;
  });
  const fixed = (policy.aptPeers ?? []).flatMap((peer) => (peer.within ? [] : [peer.name]));
  const holds = fixed.length
    ? `, and hold an apt upgrade that would change ${fixed.join(', ')}`
    : '';
  return `check packages every ${policy.intervalSeconds} seconds and ${items.length ? `replace automatic upgrades with ${items.join(', ')}` : 'withdraw all automatic upgrades'}${holds}`;
}

// The kept record itself is the entire change. The queue persists it before logging completion.
export const updateFormula: Formula<UpdatePolicy, null> = {
  name: 'packages.updates',
  version: 1,
  privilege: 'user',
  subject: () => 'policy',
  inputs: updatePolicy,
  describe,
  probe: async () => ({ known: true, found: null }),
  check: () => true,
  apply: async () => ({ ok: false, detail: 'no package command for a policy' }),
};

export function appliedPolicy(kept: readonly KeptThing[]) {
  const row = kept.find((entry) => entry.thing === policyId);
  if (row?.formula !== updateFormula.name || row.formulaVersion !== updateFormula.version) {
    return undefined;
  }
  return updatePolicy.safeParse(row.recorded).data;
}
