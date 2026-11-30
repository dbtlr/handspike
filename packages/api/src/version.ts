import { z } from 'zod';

// The version check of ADR-0040. Every request and call between the CLI, the Hub, and the Agent
// carries the `Handspike-Version` header, and the receiver checks it before the caller's
// credential. The header's name, the format of its value, and the shape of the refusal never
// change, so every version of each program can read every other's.

/** The header that names the sender's program and version, such as `cli/0.6.0`. */
export const versionHeader = 'Handspike-Version';

/** The three handspike programs that send and receive requests and calls. */
export const programs = ['cli', 'hub', 'agent'] as const;

export type Program = (typeof programs)[number];

/** A program at a version, as the header carries it. */
export type Party = {
  readonly program: Program;
  /** A semantic version, prerelease included, such as `0.6.0` or `0.6.0-next.1`. */
  readonly version: string;
};

/** Writes a party as the header's value: `<program>/<version>`. */
export function formatParty(party: Party): string {
  return `${party.program}/${party.version}`;
}

/**
 * Reads a header value. Returns `undefined` for anything that is not a known program, one slash,
 * and a semantic version without build metadata.
 */
export function parseParty(value: string): Party | undefined {
  throw new Error(`not implemented: ${value}`);
}

/** The versions a receiver accepts, both ends included, by semantic versioning's order. */
export type AcceptedRange = {
  readonly from: string;
  readonly to: string;
};

/**
 * The Hub's window for the CLI and the Agent: from `M.(m-2).0`, or `M.0.0` when `m` is below 2,
 * up to the Hub's own version. The floor never rises above the Hub's version, so a caller at
 * exactly the Hub's version, prerelease included, is always accepted.
 */
export function hubWindow(hubVersion: string): AcceptedRange {
  throw new Error(`not implemented: ${hubVersion}`);
}

/** Whether a version falls inside a range, prerelease order included. */
export function isAccepted(range: AcceptedRange, version: string): boolean {
  throw new Error(`not implemented: ${range.from} ${version}`);
}

/**
 * The body of a refusal, sent with HTTP status 426 (Upgrade Required). Its shape never changes.
 * A reader ignores a field it does not know, so this schema strips unknown keys.
 */
export const versionUnsupportedSchema = z.object({
  /** The range the receiver accepts from the sender's program. */
  accepted: z.object({ from: z.string(), to: z.string() }),
  code: z.literal('version_unsupported'),
  /** The receiver's program and version, in the header's format. */
  receiver: z.string(),
  /** One sentence on what to do. */
  remedy: z.string(),
  /** The header's value as it was sent, or null when the header was missing. */
  sender: z.string().nullable(),
});

export type VersionUnsupported = z.infer<typeof versionUnsupportedSchema>;

/** What a receiver accepts: which programs may call it, and the range it accepts from them. */
export type VersionPolicy = {
  readonly receiver: Party;
  readonly callers: readonly Program[];
  readonly accepted: AcceptedRange;
};

export type VersionDecision =
  | { readonly accepted: true; readonly sender: Party }
  | { readonly accepted: false; readonly answer: VersionUnsupported };

/**
 * Decides one request from its header value, or `null` when the header is missing. A missing or
 * malformed header, a program the receiver does not serve, and a version outside the range are
 * all refused. The remedy names which of the two programs to bring to the other's version, and
 * for a CLI that is too old it says that a process started before its binary was replaced, such
 * as one serving MCP, keeps sending its old version until it is started again.
 */
export function decideVersion(header: string | null, policy: VersionPolicy): VersionDecision {
  throw new Error(`not implemented: ${header} ${policy.receiver.program}`);
}
