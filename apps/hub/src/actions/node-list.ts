import { loadFleet } from '@handspike/engine/fleet/repo.js';
import type { ActionHandler } from '@loomcli/core';

import type { nodeListCommand } from '../commands/node-list.js';
import { pairingSummaries } from '../database/node-list.js';
import type { HeldPairing } from '../database/node-list.js';
import { openExistingDatabase } from '../database/open.js';
import { databasePathFrom, requiredFleetCheckout } from './serve.js';

/** One row of `node list`, in identity order. The Agent of a listed identity may never have reported. */
export type ListedNode = {
  readonly node: string;
  readonly declared: boolean;
  readonly pairing: HeldPairing | 'unpaired';
  readonly lastReportAt: string | null;
  readonly behind: boolean;
};

const pairingWords: Readonly<Record<ListedNode['pairing'], string>> = {
  'pair-again': 'paired with no Hub credential and must be paired again',
  paired: 'paired',
  revoked: 'revoked',
  unpaired: 'unpaired',
};

function describeNode(row: ListedNode): string {
  const declaration = row.declared ? 'declared' : 'not declared';
  const report = row.lastReportAt === null ? 'no report' : `last report at ${row.lastReportAt}`;
  return `${row.node}: ${declaration}, ${pairingWords[row.pairing]}; ${report}; ${row.behind ? 'behind' : 'not behind'}.`;
}

export const listNodes: ActionHandler<typeof nodeListCommand> = async ({ host, options, out }) => {
  const fleet = await loadFleet(await requiredFleetCheckout(host, options.fleet));
  const declared = new Set(fleet.hosts.map((entry) => entry.name));
  const database = openExistingDatabase(databasePathFrom(host, options.database));
  try {
    const paired = pairingSummaries(database);
    const names = new Set([...declared, ...paired.keys()]);
    const listed = [...names].toSorted().map((node): ListedNode => {
      const record = paired.get(node);
      return {
        behind: record?.behind ?? false,
        declared: declared.has(node),
        lastReportAt: record?.lastReportAt ?? null,
        node,
        pairing: record?.pairing ?? 'unpaired',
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
