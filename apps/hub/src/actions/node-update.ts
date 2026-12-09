import type { NodeIdentity } from '@handspike/api/identity.js';
import { EX_TEMPFAIL, EX_UNAVAILABLE, FatalError } from '@loomcli/core';
import type { ActionHandler } from '@loomcli/core';

import Package from '../../package.json' with { type: 'json' };
import type { nodeUpdateCommand } from '../commands/node-update.js';
import { openExistingDatabase } from '../database/open.js';
import { updateStore } from '../database/updates.js';
import type { AttemptOutcome, UpdateState } from '../database/updates.js';
import { hubUpdateRunner } from '../update/hub-runner.js';
import type { BringOutcome } from '../update/runner.js';
import { databasePathFrom } from './serve.js';

// `handspike-hub node update`: the operator's ask that ends step 3 (ADR-0040, ADR-0041). It runs
// step 1 with a new attempt, then step 2 when step 1 fails, in this process, under the Node's update
// lock, and reads the reports the Hub's service records until each step's bound.

/** What `node update` writes to stdout. */
export type NodeUpdateResult = {
  readonly node: NodeIdentity;
  /** The Hub's version, which the steps bring the Node to. */
  readonly version: string;
  /** Where the Node stands once the steps ended, or null when none ran. */
  readonly state: UpdateState | null;
  /** The attempts this run made, in order. */
  readonly attempts: readonly {
    readonly step: 1 | 2;
    readonly attempt: string;
    readonly outcome: AttemptOutcome | null;
    readonly detail: string | null;
  }[];
};

/** No step ran: the Node is not paired, has no Agent address, or its steps are under way. */
export class UpdateNotStartedError extends FatalError {
  static override readonly code = 'update-not-started';
  static override readonly exitCode = EX_TEMPFAIL;

  constructor(message: string) {
    super(message);
    this.name = 'UpdateNotStartedError';
  }
}

/** Both steps failed, so the Node waits for the operator again, or neither reached it. */
export class UpdateFailedError extends FatalError {
  static override readonly code = 'update-failed';
  static override readonly exitCode = EX_UNAVAILABLE;

  constructor(message: string) {
    super(message);
    this.name = 'UpdateFailedError';
  }
}

const notStarted = (node: NodeIdentity, outcome: BringOutcome): string | undefined => {
  if (outcome.kind !== 'skipped') {
    return undefined;
  }
  switch (outcome.reason) {
    case 'not-paired': {
      return `${node} is not paired, or its pairing was revoked: pairing it brings it to the Hub's version.`;
    }
    case 'no-agent-address': {
      return `The Hub has no address for the Agent of ${node}.`;
    }
    case 'under-way': {
      return `The steps that bring ${node} to the Hub's version are under way; wait for them to end.`;
    }
    case 'push-under-way': {
      return `A push to ${node} is under way; try again once it has ended.`;
    }
    default: {
      return `No step ran for ${node}: ${outcome.reason}.`;
    }
  }
};

export const updateNode: ActionHandler<typeof nodeUpdateCommand> = async ({
  args,
  host,
  options,
  out,
}) => {
  const databasePath = databasePathFrom(host, options.database);
  const database = openExistingDatabase(databasePath);
  try {
    const updates = updateStore(database);
    const before = new Set(updates.attempts(args.node).map((each) => each.attempt));
    const outcome = await hubUpdateRunner({
      builds: options.builds,
      database,
      databasePath,
      host,
      now: () => new Date().toISOString(),
      reinstallBound: options['reinstall-bound'],
      updateCallBound: options['update-call-bound'],
      version: Package.version,
    }).bring(args.node, 'operator');
    const refused = notStarted(args.node, outcome);
    if (refused !== undefined) {
      throw new UpdateNotStartedError(refused);
    }
    const made = updates.attempts(args.node).filter((each) => !before.has(each.attempt));
    await out.results({
      attempts: made.map((each) => ({
        attempt: each.attempt,
        detail: each.ended?.detail ?? null,
        outcome: each.ended?.outcome ?? null,
        step: each.step,
      })),
      node: args.node,
      state: updates.get(args.node)?.state ?? null,
      version: Package.version,
    });
    if (outcome.kind === 'current') {
      await out.info(
        `${args.node} is at ${Package.version}, through step ${String(outcome.step)}.`,
      );
      return;
    }
    throw new UpdateFailedError(
      outcome.kind === 'operator' || outcome.kind === 'offline'
        ? `${args.node} is not at ${Package.version}: ${outcome.failures.join(' ')}`
        : `${args.node} is not at ${Package.version}: the steps stopped.`,
    );
  } finally {
    database.close();
  }
};
