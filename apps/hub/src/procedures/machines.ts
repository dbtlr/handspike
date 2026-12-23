import type { Database } from 'bun:sqlite';

import type { NodeIdentity } from '@handspike/api/identity.js';

import type { AttemptWork, MachineChoice, RecordedMachine } from '../database/attempts.js';
import { pairingOf } from '../database/pairing.js';
import { ProcedureRefusedError } from './operations.js';

// A pairing can be replaced for a new machine under the Node's name, or for the same machine whose
// credentials may have leaked, and the Hub cannot tell the two apart. A run or a rollback that goes on
// from an attempt which worked on the Node before that starts only once the operator says which it is.

/** What the operator said of each Node paired again since an attempt worked on it. */
export type MachineChoices = ReadonlyMap<NodeIdentity, MachineChoice>;

/**
 * Binds each of `choices` to the pairing its Node has now, in the order of their names. Throws for a
 * Node that `pairedSince` does not name, since there is nothing to say of it.
 */
export function decidedMachines(
  database: Database,
  { pairedSince }: Pick<AttemptWork, 'pairedSince'>,
  choices: MachineChoices = new Map(),
): RecordedMachine[] {
  const unasked = [...choices.keys()].filter((node) => !pairedSince.has(node));
  if (unasked.length > 0) {
    throw new ProcedureRefusedError(
      `--machine names ${unasked.join(', ')}, but the latest attempt worked on no Node of that name that was paired again or revoked since. Leave it out.`,
    );
  }
  return [...choices]
    .toSorted(([a], [b]) => (a < b ? -1 : 1))
    .map(([node, machine]) => ({ machine, node, pairing: pairingOf(database, node) ?? null }));
}

/** The Nodes of `reached` that `pairedSince` names and `decided` says nothing of, by name. */
export const undecidedNodes = (
  reached: Iterable<NodeIdentity>,
  { pairedSince }: Pick<AttemptWork, 'pairedSince'>,
  decided: readonly RecordedMachine[],
): NodeIdentity[] =>
  [...new Set(reached)]
    .filter((node) => pairedSince.has(node) && !decided.some((each) => each.node === node))
    .toSorted();

/** Steps with those of a new machine marked as work that a rollback leaves alone. */
export const withoutEarlierMachines = <Step extends AttemptWork['inPlace'][number]>(
  inPlace: readonly Step[],
  decided: readonly RecordedMachine[],
): (Step & { readonly why?: 'new-machine' })[] =>
  inPlace.map((step) =>
    step.earlierPairing === true &&
    decided.some(({ machine, node }) => machine === 'new' && node === step.node)
      ? { ...step, why: 'new-machine' as const }
      : step,
  );

/** What a plan says of a Node its operator has yet to decide on, which its start is refused for. */
export const describeUndecided = (nodes: readonly NodeIdentity[]): string[] =>
  nodes.map(
    (node) =>
      `${node} was paired again or revoked after the latest attempt worked on it, and the Hub cannot tell whether it is still the same machine. On the same machine that work is still in place. On a new one it never ran, so a down or a later stage could act on a machine it was not meant for. Check the machine, then give --machine ${node}=same or --machine ${node}=new, both to the plan and to the start.`,
  );

/** What a plan says of the Nodes its operator decided on. */
export const describeDecided = (decided: readonly RecordedMachine[]): string[] =>
  decided.map(({ machine, node }) =>
    machine === 'same'
      ? `${node}: still the same machine since its earlier pairing ended. What the attempt did there is still in place, and a rollback takes it back.`
      : `${node}: a new machine since its earlier pairing ended. What the attempt did before that is not on it, and a rollback leaves it alone.`,
  );
