import { agentOriginOf } from '@handspike/api/credential.js';
import type { NodeIdentity } from '@handspike/api/identity.js';
import { readPairingCode } from '@handspike/api/pairing.js';
import { EX_DATAERR, EX_USAGE, FatalError } from '@loomcli/core';
import type { ActionHandler } from '@loomcli/core';

import type { nodeApproveCommand } from '../commands/node-approve.js';
import type { nodeRefuseCommand } from '../commands/node-refuse.js';
import type { nodeRequestsCommand } from '../commands/node-requests.js';
import type { nodeRevokeCommand } from '../commands/node-revoke.js';
import { nodeCredentials } from '../database/credentials.js';
import { openExistingDatabase } from '../database/open.js';
import { pairingRequests } from '../database/pairing-requests.js';
import type { ApprovalOutcome, HeldUnderIdentity } from '../database/pairing-requests.js';
import { anchorSha256, storedTrustAnchor } from '../store/trust-anchor.js';
import { databasePathFrom } from './serve.js';

// The Hub's own commands that decide whom it trusts (ADR-0053, ADR-0014): listing, approving and
// refusing pairing requests, and revoking a Node. A pairing code reaches `node approve` as an
// argument, where ADR-0053 allows it, and no message of these commands ever quotes it.

/** The `--code` value is not a pairing code. The message never quotes it. */
export class NotAPairingCodeError extends FatalError {
  static override readonly code = 'not-a-pairing-code';
  static override readonly exitCode = EX_USAGE;

  constructor() {
    super(
      'The --code value is not a pairing code: give the code the Agent shows, four groups of four letters and digits, such as K7QM-D2XP-0A9R-TNCH.',
    );
    this.name = 'NotAPairingCodeError';
  }
}

type Refusal = Exclude<ApprovalOutcome['outcome'], 'approved'>;

// What `node approve` says for each refusal of ADR-0053's table, and what to do next.
const refusals: Readonly<Record<Refusal, (node: NodeIdentity) => string>> = {
  ended: (node) =>
    `The pairing code made a pairing request for ${node} that has ended: it expired or was refused. The code is now spent. Run the Agent's pair again on the Node, and give the Hub the new code it shows.`,
  'no-match': (node) =>
    `No pairing request the Hub holds for ${node} was made with this pairing code: the code or the Node identity is wrong, or the Agent's pairing request never reached this Hub. Nothing was recorded. Check both against what the Agent shows, and that the Agent was given this Hub's address.`,
  paired: (node) =>
    `${node} is paired, so approving this pairing request would replace its pairing. The code is not spent: to replace it, give the same command again with --replace.`,
  several: (node) =>
    `The pairing code made more than one pairing request for ${node}, which happens only when another party read it. The Hub refused them all, and the code is spent. Run the Agent's pair again on the Node, and keep the new code from anyone else.`,
  spent: () =>
    "The pairing code was given to the Hub before, so it is spent and approves nothing. Run the Agent's pair again on the Node, and give the Hub the new code it shows.",
};

/** `node approve` refused, in one of the cases of ADR-0053's table, which its message names. */
export class ApprovalRefusedError extends FatalError {
  static override readonly code = 'approval-refused';
  static override readonly exitCode = EX_DATAERR;

  constructor(outcome: Refusal, node: NodeIdentity) {
    super(refusals[outcome](node));
    this.name = 'ApprovalRefusedError';
  }
}

/**
 * Approves the one pending pairing request for a Node identity whose signature the code makes
 * (ADR-0053), computing each signature from the Hub's own trust anchor. The approval pairs the Node
 * with the hashes its Agent sent, in one transaction, and the Agent finishes at its next read. Each
 * refusal throws `ApprovalRefusedError` naming its case. A text that is not a code is refused
 * without quoting it.
 */
export const approveNode: ActionHandler<typeof nodeApproveCommand> = async ({
  args,
  host,
  options,
  out,
}) => {
  const code = readPairingCode(options.code);
  if (code === undefined) {
    throw new NotAPairingCodeError();
  }
  const agentUrl = options['agent-url'];
  const agentOrigin = agentUrl === undefined ? undefined : agentOriginOf(agentUrl);
  const database = openExistingDatabase(databasePathFrom(host, options.database));
  let outcome: ApprovalOutcome;
  try {
    const anchor = storedTrustAnchor(database);
    // A Hub that never served has no anchor, and so holds no pairing request.
    outcome =
      anchor === undefined
        ? { outcome: 'no-match' }
        : pairingRequests(database).approve({
            agentOrigin,
            anchorSha256: anchorSha256(anchor.certificate),
            code,
            node: args.node,
            now: new Date().toISOString(),
            replace: options.replace,
          });
  } finally {
    database.close();
  }
  if (outcome.outcome !== 'approved') {
    throw new ApprovalRefusedError(outcome.outcome, args.node);
  }
  const replaced = outcome.replaced
    ? ' Its earlier credentials no longer work, and its Agent connection closes by the next check.'
    : '';
  const reach =
    agentOrigin === undefined
      ? 'The Hub has no address for its Agent, so it calls it never and pushes it no run.'
      : `The Hub reaches its Agent at ${agentOrigin}.`;
  await out.info(
    `Approved the pairing request of ${args.node}: the Hub accepts its Agent and CLI.${replaced} ${reach} The Agent's pair finishes the pairing when it next reads its pairing request.`,
  );
};

/** One row of `node requests`: a pending pairing request. */
export type ListedPairingRequest = {
  readonly number: number;
  readonly node: string;
  readonly arrivedAt: string;
  readonly expiresAt: string;
  readonly held: HeldUnderIdentity;
};

const heldWords: Readonly<Record<HeldUnderIdentity, string>> = {
  nothing: 'holds nothing under it',
  'pair-again': 'holds a pairing to make again under it',
  pairing: 'holds a pairing under it, which approval replaces only with --replace',
  revocation: 'holds a revoked Node under it',
};

/**
 * Lists the pending pairing requests (ADR-0053): the number each is refused by, its Node identity,
 * when it arrived and expires, and what the Hub holds under that identity. The Hub holds no code to
 * show.
 */
export const listRequests: ActionHandler<typeof nodeRequestsCommand> = async ({
  host,
  options,
  out,
}) => {
  const database = openExistingDatabase(databasePathFrom(host, options.database));
  let listed: ListedPairingRequest[];
  try {
    listed = pairingRequests(database).pending(new Date().toISOString());
  } finally {
    database.close();
  }
  await out.results(listed);
  await out.info(
    listed.length === 0
      ? 'No pending pairing requests.'
      : listed
          .map(
            (request) =>
              `${request.number}: ${request.node}, arrived at ${request.arrivedAt}, expires at ${request.expiresAt}; the Hub ${heldWords[request.held]}.`,
          )
          .join('\n'),
  );
};

/** `node refuse` named a number that is no pending pairing request. */
export class NoPendingRequestError extends FatalError {
  static override readonly code = 'no-pending-request';
  static override readonly exitCode = EX_DATAERR;

  constructor(number: number) {
    super(
      `No pending pairing request has the number ${number}: it ended, or never was. List the pending ones with node requests.`,
    );
    this.name = 'NoPendingRequestError';
  }
}

/** Refuses a pending pairing request by its number (ADR-0053), which ends it. */
export const refuseRequest: ActionHandler<typeof nodeRefuseCommand> = async ({
  args,
  host,
  options,
  out,
}) => {
  const database = openExistingDatabase(databasePathFrom(host, options.database));
  let refused;
  try {
    refused = pairingRequests(database).refuse(args.number, new Date().toISOString());
  } finally {
    database.close();
  }
  if (refused.outcome === 'not-pending') {
    throw new NoPendingRequestError(args.number);
  }
  await out.info(
    `Refused pairing request ${args.number} of ${refused.node}. Its Agent learns it at its next read.`,
  );
};

/**
 * Revokes a Node (ADR-0053, carrying ADR-0042's rule): ends its three credentials at once, and keeps
 * its recorded state and the Hub's SSH access to it. Throws `UnknownNodeError` for a Node the Hub
 * never paired.
 */
export const revokeNode: ActionHandler<typeof nodeRevokeCommand> = async ({
  args,
  host,
  options,
  out,
}) => {
  const database = openExistingDatabase(databasePathFrom(host, options.database));
  let outcome: 'revoked' | 'already-revoked';
  try {
    outcome = nodeCredentials(database).revoke(args.node, new Date().toISOString());
  } finally {
    database.close();
  }
  await out.info(
    outcome === 'revoked'
      ? `Revoked ${args.node}: the Hub refuses its Agent and CLI, and no longer calls its Agent.`
      : `${args.node} was already revoked; nothing changed.`,
  );
};
