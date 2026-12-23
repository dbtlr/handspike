import type { Database } from 'bun:sqlite';

import type { NodeIdentity, RunIdentity } from '@handspike/api/identity.js';

import { leaveOutUnfinished } from '../rollouts/missed.js';
import { recordPairingEnd } from './activity.js';
import { proceduresInPlace } from './attempts.js';
import { behindStore } from './behind.js';
import { dropHold } from './network-hold.js';
import { procedureStore } from './procedures.js';
import { runStore } from './runs.js';
import { updateStore } from './updates.js';

// The end of a pairing ends what it authorized. The Node's name can pass to another machine, or its
// credentials may have leaked, so the Hub sends nothing by itself that the earlier pairing was owed.

/** What the Hub set aside of the work made under a pairing that ended, and what it kept. */
export type SetAside = {
  /** Whether it ended the Node's behind mark. */
  readonly behind: boolean;
  /** Whether it dropped a network hold. */
  readonly networkHold: boolean;
  /** The procedures it stopped, by name. */
  readonly stopped: readonly string[];
  /** The runs it settled without hearing how they ended. */
  readonly runs: readonly RunIdentity[];
  /** The procedures whose latest attempt it kept, with work in place on the Node. */
  readonly kept: readonly string[];
};

const words = { replaced: 'paired again', revoked: 'revoked' } as const;

/**
 * Ends what the pairing of `node` authorized, because it was `event` at `at`, inside the caller's
 * transaction, which is one of `recordRaising`. Tells what it set aside, also in the activity audit log.
 */
export function endPairing(
  database: Database,
  node: NodeIdentity,
  event: keyof typeof words,
  at: string,
): SetAside {
  const procedures = procedureStore(database);
  const stopped = procedures.runningOn(node).map((run) => {
    const { procedure } = (procedures.get(run) ?? procedures.getRollback(run))!;
    leaveOutUnfinished(database, run, node, at);
    procedures.stop(run, `${node} was ${words[event]} while the procedure ran.`, at);
    return procedure;
  });
  const runs = runStore(database).endPairing(node, at);
  const networkHold = dropHold(database, node);
  const behind = behindStore(database).forget(node).length > 0;
  updateStore(database).forget(node);
  const aside = { behind, kept: proceduresInPlace(database, node), networkHold, runs, stopped };
  const reason = [`${node} was ${words[event]}.`, ...describeSetAside(node, aside)].join(' ');
  recordPairingEnd(database, node, event, reason, at);
  return aside;
}

/** What the end of a pairing set aside, for the operator, one sentence for each thing. */
export function describeSetAside(node: NodeIdentity, aside: SetAside): string[] {
  const { behind, kept, networkHold, runs, stopped } = aside;
  return [
    ...(stopped.length === 0
      ? []
      : [`Stopped ${stopped.join(', ')}, which had ${node} among its Nodes.`]),
    ...(runs.length === 0
      ? []
      : [
          `Set aside ${runs.join(', ')}, which had not ended. The Hub does not know what became of an operation that was at work.`,
        ]),
    ...(behind
      ? [
          `${node} is no longer behind. The Hub sends it nothing that an earlier apply left, until you apply again.`,
        ]
      : []),
    ...(networkHold
      ? [`Dropped the network hold. An Agent that still holds names it in its next report.`]
      : []),
    ...(kept.length === 0
      ? []
      : [
          `Kept what these procedures did on ${node}: ${kept.join(', ')}. Read the plan before you run one again or roll it back. A rollback, or a run that continues a stopped attempt, asks whether ${node} is still the same machine.`,
        ]),
  ];
}
