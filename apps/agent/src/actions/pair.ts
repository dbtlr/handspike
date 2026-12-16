import { credentialHash, hubOriginOf, newCredential } from '@handspike/api/credential.js';
import type { NodeIdentity } from '@handspike/api/identity.js';
import {
  approvalProof,
  newPairingCode,
  pairingRequestLifetimeMs,
  pairingSignature,
  sameSignature,
} from '@handspike/api/pairing.js';
import type { PairingRequestAnswer } from '@handspike/api/pairing.js';
import { policyId } from '@handspike/engine/formulas/updates.js';
import { defaultCliCredentialPath } from '@handspike/service/cli-credential.js';
import { removeFileDurably } from '@handspike/service/durable.js';
import { anchorSha256, verifiedHub } from '@handspike/service/verified-hub.js';
import {
  EX_CONFIG,
  EX_PROTOCOL,
  EX_TEMPFAIL,
  EX_UNAVAILABLE,
  escapeControlCharacters,
  FatalError,
} from '@loomcli/core';
import type { ActionHandler } from '@loomcli/core';

import Package from '../../package.json' with { type: 'json' };
import type { pairCommand } from '../commands/pair.js';
import { postPairingRequest, readPairingRequest, takeAnchor } from '../pairing/exchange.js';
import type { AcceptedVersions, PairingRequestOutcome } from '../pairing/exchange.js';
import { writeCliCredentialFile } from '../state/cli-credential.js';
import { readCredentials, withPairing, writeCredentials } from '../state/credentials.js';
import { occupied } from '../state/file-system.js';
import type { AgentStatePaths } from '../state/folder.js';
import { stateFolderFrom } from '../state/folder.js';
import { openKeptStore } from '../state/kept.js';
import {
  readPairingRequestFile,
  removePairingRequestFile,
  writePairingRequestFile,
} from '../state/pairing-request.js';
import type { PairingRequestFile } from '../state/pairing-request.js';
import { runningAccount, statePlatform, takeStateFolder } from './serve.js';

/** How often `pair` reads its pending pairing request while it waits, in milliseconds. */
export const pollIntervalMs = 2000;

/**
 * What `pair` produces on standard output: a pairing request still pending, which `--no-wait`
 * leaves, with its pairing code, or a finished pairing.
 */
export type PairResult =
  | {
      readonly state: 'pending';
      readonly code: string;
      readonly node: string;
      readonly hub_origin: string;
      /** When the pairing request expires, by the Hub's clock. */
      readonly expires_at: string;
    }
  | { readonly state: 'paired'; readonly node: string; readonly hub_origin: string };

/**
 * The Hub could not be reached or verified by the anchor, or gave an answer the Agent cannot read.
 * When a pairing request file is kept, the message says when it lapses.
 */
export class PairingHubUnreachableError extends FatalError {
  static override readonly code = 'hub-unreachable';
  static override readonly exitCode = EX_UNAVAILABLE;

  constructor(origin: string, lapsesAt?: Date) {
    const kept =
      lapsesAt === undefined
        ? ''
        : ` This Agent keeps its pairing request until ${lapsesAt.toISOString()}; running pair before then takes it up, and after then starts a new one.`;
    super(
      `The Hub at ${escapeControlCharacters(origin)} could not be reached or verified by its trust anchor, or gave an answer this Agent cannot read. Check that the Hub serves at that origin and that this machine can reach it, then run pair again.${kept}`,
    );
    this.name = 'PairingHubUnreachableError';
  }
}

/** The Hub answered 426: the Agent's version is outside the Hub's window (ADR-0040). */
export class PairingVersionUnsupportedError extends FatalError {
  static override readonly code = 'version-unsupported';
  static override readonly exitCode = EX_CONFIG;

  constructor(origin: string, accepted: AcceptedVersions | undefined) {
    const range =
      accepted === undefined
        ? ''
        : `, which accepts versions from ${escapeControlCharacters(accepted.from)} to ${escapeControlCharacters(accepted.to)}`;
    super(
      `The Hub at ${escapeControlCharacters(origin)} does not accept this Agent's version, ${Package.version}: it is outside the Hub's version window${range}. Install an Agent build inside that window, then run pair again.`,
    );
    this.name = 'PairingVersionUnsupportedError';
  }
}

/** The Hub served something that is not a certificate authority's certificate as its anchor. */
export class NotAnAnchorError extends FatalError {
  static override readonly code = 'not-an-anchor';
  static override readonly exitCode = EX_PROTOCOL;

  constructor(origin: string) {
    super(
      `The Hub at ${escapeControlCharacters(origin)} served a trust anchor that is not a certificate authority's certificate, so this Agent cannot verify the Hub by it. Check that the origin names a handspike Hub.`,
    );
    this.name = 'NotAnAnchorError';
  }
}

/** The Hub holds as many pending pairing requests as it keeps, and answered 429. */
export class PairingRequestsFullError extends FatalError {
  static override readonly code = 'pairing-requests-full';
  static override readonly exitCode = EX_TEMPFAIL;

  constructor(origin: string) {
    super(
      `The Hub at ${escapeControlCharacters(origin)} holds as many pending pairing requests as it keeps. Refuse the ones an operator does not recognize with handspike-hub node refuse, or wait until they expire, then run pair again.`,
    );
    this.name = 'PairingRequestsFullError';
  }
}

/** How a pairing request ended without a pairing. */
export type EndedAs = 'refused' | 'expired' | 'not-held';

const endedSentences: Readonly<Record<EndedAs, string>> = {
  expired: 'The pairing request expired before an operator approved it on the Hub.',
  'not-held':
    'The Hub holds no such pairing request: it never arrived there, or the Hub ended it more than a day ago, or its store was reset.',
  refused: 'An operator refused the pairing request on the Hub.',
};

/** The pairing request was refused, expired, or is not held, and `pair` removed its file. */
export class PairingRequestEndedError extends FatalError {
  static override readonly code = 'pairing-request-ended';
  static override readonly exitCode = EX_TEMPFAIL;

  readonly endedAs: EndedAs;

  constructor(endedAs: EndedAs) {
    super(
      `${endedSentences[endedAs]} This Node is not paired. Run pair again to send a new pairing request.`,
    );
    this.name = 'PairingRequestEndedError';
    this.endedAs = endedAs;
  }
}

/** An approval whose proof is not the one the pairing code makes: `pair` removed its file. */
export class PairingProofError extends FatalError {
  static override readonly code = 'pairing-proof-failed';
  static override readonly exitCode = EX_PROTOCOL;

  constructor(origin: string) {
    super(
      `The Hub at ${escapeControlCharacters(origin)} answered that the pairing request was approved, but with a proof the pairing code does not make, so something other than the Hub that was given the code may have answered. This Node stays unpaired. Run pair again to send a new pairing request.`,
    );
    this.name = 'PairingProofError';
  }
}

/** The pairing request's 15 minutes passed by the Agent's clock while `pair` waited. */
export class PairingRequestLapsedError extends FatalError {
  static override readonly code = 'pairing-request-lapsed';
  static override readonly exitCode = EX_TEMPFAIL;

  constructor(node: string) {
    super(
      `No operator approved the pairing request for ${escapeControlCharacters(node)} within its 15 minutes by this machine's clock, so pair stopped waiting. Run pair again: it reads the pairing request on the Hub, and starts a new one once the Hub has ended it.`,
    );
    this.name = 'PairingRequestLapsedError';
  }
}

// What one run of `pair` works with.
type Pairing = {
  readonly origin: string;
  readonly node: NodeIdentity;
  readonly paths: AgentStatePaths;
  readonly platform: NodeJS.Platform;
  readonly cliCredentialPath: string;
  readonly uid: number;
  readonly wait: boolean;
  readonly signal: AbortSignal;
  readonly now: () => Date;
  readonly info: (message: string) => Promise<void>;
  readonly warn: (message: string) => void;
};

// A Hub verified by the anchor a pairing request file holds.
type VerifiedHub = ReturnType<typeof verifiedHub>;

/** When the pairing request of `file` lapses by the Agent's clock: 15 minutes after it was made. */
export function lapseOf(file: Pick<PairingRequestFile, 'createdAt'>): Date {
  return new Date(Date.parse(file.createdAt) + pairingRequestLifetimeMs);
}

/**
 * Pairs this Node with the Hub by ADR-0053's exchange. An operator runs it as the managed account,
 * never as root, while the Agent is stopped:
 *
 * 1. Refuses root, as `serve` does. The command's validators have refused a Hub URL that is not
 *    https and a Node identity that is not one.
 * 2. Resolves the CLI's credential file under the account's home, and the state folder as
 *    `expect-attempt` does, and checks and locks it as `serve` does, so it fails at once with
 *    `StateFolderLockedError` while the Agent runs. It holds the lock until it ends, waiting
 *    included, and reads the credential store, so an unreadable store fails before any call.
 * 3. When the state folder holds a pairing request file, takes it up by the table of ADR-0053: a
 *    file for another origin or Node identity is removed; otherwise the pairing request is read on
 *    the Hub, verified by the file's anchor. A Hub that cannot be reached or verified keeps a file
 *    less than 15 minutes old, failing with when it lapses, and has an older one removed.
 * 4. Otherwise takes the Hub's anchor, makes the two credentials and the pairing code, writes the
 *    pairing request file, and posts the pairing request, which holds only hashes and the
 *    signature.
 * 5. On `pending`, shows the code to the operator once on standard error, with the Hub command
 *    that approves it, and reads the pairing request every `pollIntervalMs` until it is approved
 *    or ended, or its 15 minutes pass by the Agent's clock. With `--no-wait` it exits at once with
 *    the pending result, which holds the code, on standard output.
 * 6. On `approved` with a correct proof, writes the credential store and then the CLI's credential
 *    file, each with the anchor, removes the capture scope and the check-in interval the earlier
 *    pairing's Hub gave (ADR-0043), and removes the pairing request file last, so a `pair`
 *    interrupted on the way finishes when it runs again. A proof that fails removes the file and
 *    writes nothing.
 *
 * The Agent takes the pairing at its next start. The pairing code goes to the operator's note, the
 * pending result and the pairing request file, and nowhere else; no message names a credential.
 */
export const pairAgent: ActionHandler<typeof pairCommand> = async ({
  host,
  options,
  out,
  signal,
}) => {
  const uid = runningAccount(host);
  const origin = hubOriginOf(options.hub);
  if (origin === undefined) {
    // The command's validator has refused such a URL already.
    throw new TypeError('The Hub URL is not an https origin.');
  }
  const cliCredentialPath = defaultCliCredentialPath(host.env);
  const folder = stateFolderFrom(host, options.state, 'installed-unit');
  const platform = statePlatform(host.platform);
  const { lock, paths } = await takeStateFolder({
    folder,
    platform,
    uid,
    warn: (message) => out.warn(message),
  });
  let result: PairResult;
  try {
    readCredentials(paths.credentials);
    result = await pairWith({
      cliCredentialPath,
      info: async (message) => out.info(message),
      node: options.node,
      now: () => new Date(),
      origin,
      paths,
      platform,
      signal,
      uid,
      wait: options.wait,
      warn: (message) => {
        void out.warn(message);
      },
    });
  } finally {
    lock.release();
  }
  await out.results(result);
};

// Steps 3 and 4: take up the pairing request file, or send a new pairing request.
async function pairWith(pairing: Pairing): Promise<PairResult> {
  const { node, origin, paths, platform } = pairing;
  const kept = readPairingRequestFile(paths.pairingRequest, platform);
  if (kept !== undefined) {
    if (kept.hubOrigin !== origin || kept.node !== node) {
      removePairingRequestFile(paths.pairingRequest, platform);
    } else {
      const resumed = await takeUp(pairing, kept);
      if (resumed !== 'start-new') {
        return resumed;
      }
    }
  }
  return sendNew(pairing);
}

// Reads the pairing request of a kept file on the Hub and settles it, or answers `start-new` when
// the Hub cannot be reached or verified and the file has lapsed, which it then removes.
async function takeUp(
  pairing: Pairing,
  file: PairingRequestFile,
): Promise<PairResult | 'start-new'> {
  const hub = verifiedHub(file.hubOrigin, file.hubAnchor);
  const outcome = await readPairingRequest({
    origin: file.hubOrigin,
    send: hub.fetch,
    signal: pairing.signal,
    signature: file.signature,
    version: Package.version,
  });
  if (outcome.kind === 'unreachable' && pairing.now() >= lapseOf(file)) {
    removePairingRequestFile(pairing.paths.pairingRequest, pairing.platform);
    await pairing.info(
      'The Hub could not be reached or verified for the pairing request this Agent kept, which is more than 15 minutes old, so pair sends a new one.',
    );
    return 'start-new';
  }
  return settle(pairing, file, hub, outcome, false);
}

// Step 4: takes the anchor, writes a new pairing request file, posts it, and settles the answer.
async function sendNew(pairing: Pairing): Promise<PairResult> {
  const { node, origin, paths, platform, signal } = pairing;
  const taken = await takeAnchor(origin, Package.version, signal);
  switch (taken.kind) {
    case 'unreachable': {
      throw new PairingHubUnreachableError(origin);
    }
    case 'version-unsupported': {
      throw new PairingVersionUnsupportedError(origin, taken.accepted);
    }
    case 'not-an-anchor': {
      throw new NotAnAnchorError(origin);
    }
    case 'anchor': {
      break;
    }
    default: {
      return taken satisfies never;
    }
  }
  const hub = verifiedHub(origin, taken.anchor);
  const agentCredential = newCredential('agent');
  const cliCredential = newCredential('cli');
  const code = newPairingCode();
  const agentCredentialSha256 = credentialHash(agentCredential);
  const cliCredentialSha256 = credentialHash(cliCredential);
  const signature = pairingSignature(code, {
    agentCredentialSha256,
    anchorSha256: anchorSha256(taken.anchor),
    cliCredentialSha256,
    node,
  });
  const file: PairingRequestFile = {
    agentCredential,
    cliCredential,
    code,
    createdAt: pairing.now().toISOString(),
    hubAnchor: taken.anchor,
    hubOrigin: origin,
    node,
    signature,
  };
  // Written before the post, so the Hub never holds a pairing request whose credentials the Agent
  // lost (ADR-0053).
  writePairingRequestFile(paths.pairingRequest, file, platform);
  const outcome = await postPairingRequest({
    origin,
    request: {
      agent_credential_sha256: agentCredentialSha256,
      cli_credential_sha256: cliCredentialSha256,
      node,
      signature,
    },
    send: hub.fetch,
    signal,
    version: Package.version,
  });
  if (outcome.kind === 'full' || outcome.kind === 'version-unsupported') {
    // The Hub refused to hold the pairing request, so nothing can finish it.
    removePairingRequestFile(paths.pairingRequest, platform);
  }
  return settle(pairing, file, hub, outcome, true);
}

// The answer of an outcome, or the failure that ends `pair` for any other outcome. A pairing
// request the Hub does not hold has its file removed; every other failure keeps it.
function answerOf(
  pairing: Pairing,
  file: PairingRequestFile,
  outcome: PairingRequestOutcome,
): PairingRequestAnswer {
  switch (outcome.kind) {
    case 'unreachable': {
      throw new PairingHubUnreachableError(file.hubOrigin, lapseOf(file));
    }
    case 'version-unsupported': {
      throw new PairingVersionUnsupportedError(file.hubOrigin, outcome.accepted);
    }
    case 'full': {
      throw new PairingRequestsFullError(file.hubOrigin);
    }
    case 'not-held': {
      removePairingRequestFile(pairing.paths.pairingRequest, pairing.platform);
      throw new PairingRequestEndedError('not-held');
    }
    case 'answer': {
      return outcome.answer;
    }
    default: {
      return outcome satisfies never;
    }
  }
}

// Steps 5 and 6: acts on what the Hub answered of the pairing request `file`.
async function settle(
  pairing: Pairing,
  file: PairingRequestFile,
  hub: VerifiedHub,
  outcome: PairingRequestOutcome,
  sent: boolean,
): Promise<PairResult> {
  const answer = answerOf(pairing, file, outcome);
  if (answer.state !== 'pending') {
    return finishOrEnd(pairing, file, answer);
  }
  if (!pairing.wait) {
    await pairing.info(
      `${sent ? 'Sent' : 'The Hub still holds'} the pairing request for ${file.node}, pending until ${answer.expires_at}. Give its pairing code to handspike-hub node approve on the Hub.`,
    );
    return {
      code: file.code,
      expires_at: answer.expires_at,
      hub_origin: file.hubOrigin,
      node: file.node,
      state: 'pending',
    };
  }
  // The operator's note: the one place on this machine, beside the pairing request file and the
  // pending result, where the pairing code appears (ADR-0053).
  await pairing.info(
    `Pairing code for ${file.node}: ${file.code}. It lasts until ${answer.expires_at}. On the Hub, run: handspike-hub node approve ${file.node} --code ${file.code}`,
  );
  return finishOrEnd(pairing, file, await untilNotPending(pairing, file, hub));
}

// Reads the pairing request every `pollIntervalMs` until the Hub answers anything but pending.
// Throws `PairingRequestLapsedError` once its 15 minutes pass by the Agent's clock.
async function untilNotPending(
  pairing: Pairing,
  file: PairingRequestFile,
  hub: VerifiedHub,
): Promise<Exclude<PairingRequestAnswer, { state: 'pending' }>> {
  const lapsesAt = lapseOf(file).getTime();
  for (;;) {
    const left = lapsesAt - pairing.now().getTime();
    if (left <= 0) {
      throw new PairingRequestLapsedError(file.node);
    }
    // oxlint-disable-next-line eslint/no-await-in-loop -- each read waits for the one before.
    await abortableSleep(Math.min(pollIntervalMs, left), pairing.signal);
    if (pairing.now().getTime() >= lapsesAt) {
      throw new PairingRequestLapsedError(file.node);
    }
    const answer = answerOf(
      pairing,
      file,
      // oxlint-disable-next-line eslint/no-await-in-loop -- each read waits for the one before.
      await readPairingRequest({
        origin: file.hubOrigin,
        send: hub.fetch,
        signal: pairing.signal,
        signature: file.signature,
        version: Package.version,
      }),
    );
    if (answer.state !== 'pending') {
      return answer;
    }
  }
}

// Resolves after `ms`, or rejects with the signal's reason as soon as it aborts.
async function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  const { promise, reject, resolve } = Promise.withResolvers<undefined>();
  const stop = (): void => {
    clearTimeout(timer);
    reject(signal.reason);
  };
  const timer = setTimeout(() => {
    signal.removeEventListener('abort', stop);
    resolve(undefined);
  }, ms);
  signal.addEventListener('abort', stop, { once: true });
  await promise;
}

// An answer that is not pending: an approval, which finishes the pairing when its proof is
// correct, or an end.
async function finishOrEnd(
  pairing: Pairing,
  file: PairingRequestFile,
  answer: Exclude<PairingRequestAnswer, { state: 'pending' }>,
): Promise<PairResult> {
  const { paths, platform } = pairing;
  if (answer.state !== 'approved') {
    removePairingRequestFile(paths.pairingRequest, platform);
    throw new PairingRequestEndedError(answer.state);
  }
  const proof = approvalProof(file.code, {
    hubCredentialSha256: answer.hub_credential_sha256,
    signature: file.signature,
  });
  if (!sameSignature(answer.proof, proof)) {
    removePairingRequestFile(paths.pairingRequest, platform);
    throw new PairingProofError(file.hubOrigin);
  }
  const store = withPairing(readCredentials(paths.credentials), {
    agentCredential: file.agentCredential,
    hubAnchor: file.hubAnchor,
    hubCredentialSha256: answer.hub_credential_sha256,
    hubOrigin: file.hubOrigin,
    node: file.node,
  });
  // A different pairing can never exercise the previous Hub's delegated permission,
  // even if the Agent stops just after the credential store changes.
  if (occupied(paths.kept)) {
    const now = new Date().toISOString();
    const kept = openKeptStore({ now, paths, platform, warn: pairing.warn });
    try {
      kept.apply(policyId, { kind: 'retire' }, now);
    } finally {
      kept.close();
    }
  }
  writeCredentials(paths.credentials, store, platform);
  writeCliCredentialFile(
    pairing.cliCredentialPath,
    {
      credential: file.cliCredential,
      hub_anchor: file.hubAnchor,
      hub_origin: file.hubOrigin,
      node: file.node,
    },
    { platform, uid: pairing.uid, warn: pairing.warn },
  );
  for (const given of [paths.captureScope, paths.checkInInterval]) {
    removeFileDurably(given, platform);
  }
  removePairingRequestFile(paths.pairingRequest, platform);
  await pairing.info(
    `Paired this Node as ${file.node} with the Hub at ${file.hubOrigin}. The Agent takes the pairing when it next starts.`,
  );
  return { hub_origin: file.hubOrigin, node: file.node, state: 'paired' };
}
