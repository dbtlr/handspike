import { nodeIdentitySchema } from '@handspike/api/identity.js';
import { loadFleet } from '@handspike/engine/fleet/repo.js';
import type { ActionHandler } from '@loomcli/core';

import type { nodeListCommand } from '../commands/node-list.js';
import { nodeStates } from '../database/node-list.js';
import type { NodeState } from '../database/node-list.js';
import { openExistingDatabase } from '../database/open.js';
import { updateStore } from '../database/updates.js';
import { updateStanding } from '../update/describe.js';
import type { UpdateStanding } from '../update/describe.js';
import { databasePathFrom, requiredFleetCheckout } from './serve.js';

/**
 * One row of `node list`, in identity order: whether the Fleet configuration declares it, its state
 * or `unpaired` when the Hub holds nothing under it, whether a pending
 * pairing request names it, when the Hub last received a report, whether it is behind, and where the
 * update to the Hub's version stands, or null when none is under way or left over.
 */
export type ListedNode = {
  readonly node: string;
  readonly declared: boolean;
  readonly state: NodeState | 'unpaired';
  readonly pendingRequest: boolean;
  readonly lastReportAt: string | null;
  readonly behind: boolean;
  readonly update: UpdateStanding | null;
};

const stateWords: Readonly<Record<ListedNode['state'], string>> = {
  'pair-again': 'to pair again',
  paired: 'paired',
  pending: 'pending',
  ready: 'ready',
  reported: 'reported',
  revoked: 'revoked',
  unpaired: 'unpaired',
};

function describeNode(row: ListedNode): string {
  const declaration = row.declared ? 'declared' : 'not declared';
  const request = row.pendingRequest ? ', a pairing request is pending' : '';
  const report = row.lastReportAt === null ? 'no report' : `last report at ${row.lastReportAt}`;
  const line = `${row.node}: ${declaration}, ${stateWords[row.state]}${request}; ${report}; ${row.behind ? 'behind' : 'not behind'}.`;
  if (row.update === null) {
    return line;
  }
  return `${line} ${row.update.state === 'operator' ? 'Needs the operator. ' : ''}${row.update.detail}`;
}

export const listNodes: ActionHandler<typeof nodeListCommand> = async ({ host, options, out }) => {
  const fleet = await loadFleet(await requiredFleetCheckout(host, options.fleet));
  const declared = new Set(fleet.hosts.map((entry) => entry.name));
  const database = openExistingDatabase(databasePathFrom(host, options.database));
  try {
    const held = nodeStates(database, new Date().toISOString());
    const updates = updateStore(database);
    const names = new Set([...declared, ...held.keys()]);
    const listed = [...names].toSorted().map((node): ListedNode => {
      const record = held.get(node);
      // The Hub updates only a Node whose pairing holds.
      const updated = record !== undefined && !['revoked', 'pair-again'].includes(record.state);
      return {
        behind: record?.behind ?? false,
        declared: declared.has(node),
        lastReportAt: record?.lastReportAt ?? null,
        node,
        pendingRequest: record?.pendingRequest ?? false,
        state: record?.state ?? 'unpaired',
        update: (updated && updateStanding(updates.get(nodeIdentitySchema.parse(node)))) || null,
      };
    });
    await out.results(listed);
    await out.info(
      listed.length === 0
        ? 'No identities declared or paired.'
        : listed.map(describeNode).join('\n'),
    );
  } finally {
    database.close();
  }
};
