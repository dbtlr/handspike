import type { Database } from 'bun:sqlite';

import { canonicalJson } from '@handspike/api/json.js';
import type { HoldReason } from '@handspike/api/requests.js';
import { listEntry, stageOf } from '@handspike/engine/fleet/rollouts.js';
import type { ListedNode, ListedStage } from '@handspike/engine/fleet/rollouts.js';
import type { Operation } from '@handspike/engine/formula/formula.js';
import { isMap } from '@handspike/engine/layers/values.js';
import { touchedBy } from '@handspike/engine/plan/declarations.js';
import type { Declaration } from '@handspike/engine/plan/declarations.js';

import { releaseStore } from '../database/releases.js';
import type { ReleasedText, StageRef } from '../database/releases.js';

// Which operations of a Node's plan wait for a stage of a procedure: docs/procedures.md, "What a
// listing holds". A stage lists a thing for a Node when one of its entries names it there, or names
// it on another of its Nodes, or once did: then what the Node must have is that it is gone.

/** One thing a stage lists for a Node. */
export type ListedThing = {
  readonly thing: string;
  /** The declaration's kind and name, for a person. */
  readonly name: string;
  /** The digest of its text as the Node composes it, or null when the Node must not have it. */
  readonly text: string | null;
  readonly entries: readonly string[];
  readonly declaration: Declaration | undefined;
  /** Set when the Node declares the thing apart from the list, so the stage leaves it alone. */
  readonly apart: boolean;
};

// The composition can hold a field set to `undefined`, which is no part of the text.
function withoutUndefined(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(withoutUndefined);
  }
  return isMap(value)
    ? Object.fromEntries(
        Object.entries(value).flatMap(([key, each]) =>
          each === undefined ? [] : [[key, withoutUndefined(each)]],
        ),
      )
    : value;
}

/** Identifies a declaration's whole text as its Node composes it, with what it waits for. */
export const textDigest = ({ kind, requires, value }: Declaration): string =>
  new Bun.CryptoHasher('sha256')
    .update(canonicalJson(withoutUndefined({ kind, requires, value })))
    .digest('hex');

const nameOf = ({ kind, name }: Declaration) => `${kind} ${name}`;

/**
 * What `stage` lists for each of its Nodes. The things are the same on every Node, so that a release
 * says of each Node that lacks one that it is to be gone there. A Node that declares one apart from
 * the list, as in a scope's own file, gets that text too, so that a list which takes it up later
 * needs a release of its own.
 */
export function listedThings(
  stage: ListedStage,
  released: readonly ReleasedText[] = [],
): ReadonlyMap<string, readonly ListedThing[]> {
  const current = new Set(stage.entries.map(listEntry));
  const all = new Map<string, { name: string; entries: Set<string> }>();
  const note = (thing: string, name: string, entries: readonly string[]) => {
    const known = all.get(thing) ?? { entries: new Set<string>(), name };
    all.set(thing, known);
    for (const entry of entries) {
      known.entries.add(entry);
    }
  };
  for (const { declared, listed } of stage.nodes.values()) {
    for (const [thing, entries] of listed) {
      note(thing, nameOf(declared.get(thing)!), entries);
    }
  }
  for (const { entries, name, thing } of released) {
    const still = entries.filter((entry) => current.has(entry));
    if (still.length > 0) {
      note(thing, name, still);
    }
  }
  const things = [...all].toSorted(([a], [b]) => (a < b ? -1 : 1));
  const forNode = ({ declared, listed }: ListedNode) =>
    things.map(([thing, { entries, name }]): ListedThing => {
      const declaration = declared.get(thing);
      const apart = declaration !== undefined && !listed.has(thing);
      return {
        apart,
        declaration,
        entries: [...entries].toSorted(),
        name,
        text: declaration === undefined || apart ? null : textDigest(declaration),
        thing,
      };
    });
  return new Map([...stage.nodes].map(([node, each]) => [node, forNode(each)]));
}

/** What `stage` releases now, given what it released last. */
export const releaseOf = (
  stage: ListedStage,
  released: readonly ReleasedText[] | undefined,
): ReleasedText[] =>
  [...listedThings(stage, released)].flatMap(([node, things]) =>
    things.map(({ entries, name, text, thing }) => ({ entries, name, node, text, thing })),
  );

// A Node the release recorded takes only its own text. One that joined the stage since takes the text
// of any Node the release recorded.
function isReleased(
  released: readonly ReleasedText[] | undefined,
  node: string,
  { text, thing }: ListedThing,
): boolean {
  const recorded = released?.filter((each) => each.thing === thing) ?? [];
  const own = recorded.filter((each) => each.node === node);
  return (own.length > 0 ? own : recorded).some((each) => each.text === text);
}

// Whether a release tells what each entry now on the stage's list places. Until one does, nothing
// tells what a use the list has gained placed before.
const coversList = (
  { entries }: ListedStage,
  released: readonly ReleasedText[] | undefined,
): boolean => {
  const covered = new Set(released?.flatMap((each) => each.entries));
  return entries.every((entry) => covered.has(listEntry(entry)));
};

type GatedStage = StageRef & {
  readonly covered: boolean;
  readonly released: readonly ReleasedText[] | undefined;
  readonly things: ReadonlyMap<string, ListedThing>;
};

/** What the stages of the fleet's procedures say of one Node's operations. */
export type StageGate = {
  /** Why `op` waits for a stage, or `undefined` when none holds it. `except` holds nothing. */
  readonly hold: (
    op: Pick<Operation, 'formula' | 'id' | 'inputs'>,
    except?: readonly StageRef[],
  ) => HoldReason | undefined;
  /** Whether the Node, whose plan leaves the things of `unsettled` to do, matches what `stage` released. */
  readonly matches: (stage: StageRef, unsettled: ReadonlySet<string>) => boolean;
  /** What `stage` lists for the Node. */
  readonly listed: (stage: StageRef) => readonly ListedThing[];
};

export const sameStage = (a: StageRef, b: StageRef): boolean =>
  a.procedure === b.procedure && a.stage === b.stage;

const waitsFor = ({ procedure, stage }: StageRef, unknownParts: boolean): HoldReason => ({
  kind: 'requires-held',
  operation: stageOf({ procedure, stage }),
  rollout: { ...(unknownParts && { unknownParts }), procedure, stage },
});

export function stageGate(
  database: Database,
  stages: readonly ListedStage[],
  node: string,
): StageGate {
  const releases = releaseStore(database);
  const gated = stages
    .filter((stage) => stage.nodes.has(node))
    .map((stage): GatedStage => {
      const released = releases.of(stage);
      const things = listedThings(stage, released).get(node) ?? [];
      return {
        covered: coversList(stage, released),
        procedure: stage.procedure,
        released,
        stage: stage.stage,
        things: new Map(things.filter(({ apart }) => !apart).map((each) => [each.thing, each])),
      };
    });
  return {
    hold: (op, except = []) => {
      const waits = gated.filter((stage) => !except.some((other) => sameStage(stage, other)));
      const touched = touchedBy(op);
      // A renamed step's kept check goes with its new name, so a list of that name knows the old one.
      const renamesListed = touched.some(
        ({ thing, withdraws }) => !withdraws && gated.some(({ things }) => things.has(thing)),
      );
      for (const { thing, withdraws } of touched) {
        const listing = gated.filter(({ things }) => things.has(thing));
        const holding = listing.find(
          (stage) =>
            waits.includes(stage) && !isReleased(stage.released, node, stage.things.get(thing)!),
        );
        if (holding !== undefined) {
          return waitsFor(holding, false);
        }
        // Of a thing no stage lists, a stage whose list no release covers may have placed it.
        const unknown =
          withdraws && !renamesListed && listing.length === 0
            ? waits.find(({ covered }) => !covered)
            : undefined;
        if (unknown !== undefined) {
          return waitsFor(unknown, true);
        }
      }
      return undefined;
    },
    listed: (stage) => [...(gated.find((each) => sameStage(each, stage))?.things.values() ?? [])],
    matches: (ref, unsettled) => {
      const stage = gated.find((each) => sameStage(each, ref));
      const recorded = new Set(stage?.released?.map(({ thing }) => thing));
      // A stage that no longer lists anything for the Node left it nothing to catch up on, and neither
      // does what its list has gained since the release.
      return [...(stage?.things.values() ?? [])]
        .filter(({ thing }) => recorded.has(thing))
        .every((thing) => !unsettled.has(thing.thing) && isReleased(stage?.released, node, thing));
    },
  };
}
