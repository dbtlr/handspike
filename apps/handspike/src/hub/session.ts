import { HubRequestError } from '@handspike/api/hub-client.js';
import type { HubClient } from '@handspike/api/hub-client.js';
import type { NodeIdentity } from '@handspike/api/identity.js';
import {
  EX_CONFIG,
  EX_DATAERR,
  EX_NOPERM,
  EX_PROTOCOL,
  EX_UNAVAILABLE,
  escapeControlCharacters,
  FatalError,
  provider,
  translate,
} from '@loomcli/core';
import type { Provider } from '@loomcli/core';

// The CLI's way to the Hub (ADR-0014, ADR-0046, ADR-0053): its credential file names the Hub's
// origin and trust anchor, the Node, and the CLI credential, and every request goes to that origin
// alone, over TLS the anchor verifies. A request the Hub
// refuses, or that gets no answer the CLI can read, fails as one of the classes here, and no message
// names the credential.

/** What a Command that sends requests to the Hub reads. */
export type HubSession = {
  readonly client: HubClient;
  /** The Node the credential belongs to: every request acts on it. */
  readonly node: NodeIdentity;
  /** The Hub's origin, the only place the credential goes. */
  readonly origin: string;
  /**
   * How the run received its inputs: `argv` from a command line, `name` from a caller that invokes
   * the Command by name, as an MCP tool call does, where nobody answers a question.
   */
  readonly invokedBy: 'argv' | 'name';
};

/** The session a Command opts in to with `uses: [hubSession]`. Reading it reads the credential file. */
export const hubSession: Provider<'hub', HubSession> = provider('hub', {
  load: () => import('./open-session.js'),
});

/**
 * The CLI has no credential file it can read, or one without the Hub's trust anchor or with a plain
 * HTTP origin, as a pairing bundle wrote it, so it is not paired (ADR-0053).
 */
export class NotPairedError extends FatalError {
  static override readonly code = 'not-paired';
  static override readonly exitCode = EX_CONFIG;

  constructor(path: string) {
    super(
      `This Node's CLI is not paired: ${escapeControlCharacters(path)} is missing, or holds no valid credential, Hub trust anchor, or https Hub origin. Pair this Node again: run handspike-agent pair --hub <origin> --node <node> on this Node while its Agent is stopped, then give the pairing code it shows to handspike-hub node approve <node> --code <code> on the Hub.`,
    );
    this.name = 'NotPairedError';
  }
}

/** The Hub could not be reached, failed to answer (HTTP 500 or above), or is stopping. */
export class HubUnreachableError extends FatalError {
  static override readonly code = 'hub-unreachable';
  static override readonly exitCode = EX_UNAVAILABLE;

  constructor(message: string) {
    super(message);
    this.name = 'HubUnreachableError';
  }
}

/** The Hub gave an answer this CLI cannot read. */
export class HubAnswerError extends FatalError {
  static override readonly code = 'hub-answer-unreadable';
  static override readonly exitCode = EX_PROTOCOL;

  constructor(message: string) {
    super(message);
    this.name = 'HubAnswerError';
  }
}

/** The Hub refused the CLI's credential, or its version. */
export class HubRefusedError extends FatalError {
  static override readonly code = 'hub-refused';
  static override readonly exitCode = EX_NOPERM;

  constructor(message: string) {
    super(message);
    this.name = 'HubRefusedError';
  }
}

/** The Node does not hold the grant the request needs. */
export class NotGrantedError extends FatalError {
  static override readonly code = 'not-granted';
  static override readonly exitCode = EX_NOPERM;

  constructor(message: string) {
    super(message);
    this.name = 'NotGrantedError';
  }
}

/** The Hub serves without a Fleet configuration checkout it can read, so it makes no plan. */
export class NoFleetConfigurationError extends FatalError {
  static override readonly code = 'no-fleet-configuration';
  static override readonly exitCode = EX_UNAVAILABLE;

  constructor(message: string) {
    super(message);
    this.name = 'NoFleetConfigurationError';
  }
}

/** The Hub holds no such run of this Node, or does not serve the request. */
export class HubNotFoundError extends FatalError {
  static override readonly code = 'not-found';
  static override readonly exitCode = EX_DATAERR;

  constructor(message: string) {
    super(message);
    this.name = 'HubNotFoundError';
  }
}

/** The failure a request the Hub did not answer as the CLI can read ends the run with. */
export function requestFailure(error: HubRequestError): FatalError {
  const hub = `The Hub at ${escapeControlCharacters(error.origin)}`;
  const { problem } = error;
  switch (problem.kind) {
    case 'unreachable': {
      return new HubUnreachableError(
        `${hub} could not be reached, or not verified by the trust anchor this Node was paired with. Check that it is serving and that this machine can reach it. When the Hub's store was reset, pair this Node again.`,
      );
    }
    case 'unexpected': {
      if (problem.status >= 500) {
        return new HubUnreachableError(
          `${hub} failed to answer (HTTP ${String(problem.status)}). Check the Hub's log, and try again.`,
        );
      }
      return new HubAnswerError(
        `${hub} gave an answer this CLI cannot read (HTTP ${String(problem.status)}). Bring this CLI to the Hub's version.`,
      );
    }
    case 'unauthenticated': {
      return new HubRefusedError(
        `${hub} does not accept this Node's CLI credential: the Hub revoked it, or paired this Node again. Pair this Node again with handspike-agent pair on this Node and handspike-hub node approve on the Hub.`,
      );
    }
    case 'version-unsupported': {
      return new HubRefusedError(
        `${hub} does not accept this CLI's version: ${escapeControlCharacters(problem.answer.remedy)}`,
      );
    }
    case 'not-granted': {
      return new NotGrantedError(
        `This Node does not hold the ${escapeControlCharacters(problem.grant)} grant. Check grants in the Node's file under fleet/hosts and grants.yaml in its matching scopes on the Hub.`,
      );
    }
    case 'no-fleet-configuration': {
      return new NoFleetConfigurationError(
        `${hub} makes no plan: it serves without a Fleet configuration, or cannot read the one it serves with. Serve the Hub with --fleet, or, when it has one, fix the checkout as the Hub's log says.`,
      );
    }
    case 'stopping': {
      return new HubUnreachableError(
        `${hub} is stopping, so it took on nothing. Try again once it serves again.`,
      );
    }
    case 'not-found': {
      return new HubNotFoundError(
        `${hub} holds no such run of this Node, or does not serve the request. Check the run's identity, or bring the Hub to this CLI's version.`,
      );
    }
    default: {
      return problem satisfies never;
    }
  }
}

/** Turns every request the Hub did not answer as the CLI can read into its failure. */
export const hubRequestFailures = translate(HubRequestError, requestFailure);
