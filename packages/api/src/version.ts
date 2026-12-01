import { z } from 'zod';

// The version check of ADR-0040. Every request and call between the CLI, the Hub, and the Agent
// carries the `Handspike-Version` header, and the receiver checks it before the caller's
// credential. The header's name, the grammar of its value, and the shape of the refusal never
// change, so every version of each program can read every other's.

/** The header that names the sender's program and version, such as `cli/0.6.0`. */
export const versionHeader = 'Handspike-Version';

/** The three handspike programs that send and receive requests and calls. */
export const programs = ['cli', 'hub', 'agent'] as const;

export type Program = (typeof programs)[number];

/** A program at a version, as the header carries it. */
export type Party = {
  readonly program: Program;
  /**
   * A semantic version, prerelease included and build metadata excluded, such as `0.6.0` or
   * `0.6.0-next.1`. Handspike's versions never carry build metadata.
   */
  readonly version: string;
};

/**
 * Writes a party as the header's value: `<program>/<version>`. Throws when the version is not one
 * `parseParty` reads, so no program can send a header its peers refuse as malformed.
 */
export function formatParty(party: Party): string {
  throw new Error(`not implemented: ${party.program}`);
}

/**
 * Reads a header value. The grammar is exact: a program in lower case, one `/`, and a semantic
 * version without build metadata, with nothing before or after. Returns `undefined` for anything
 * else, the empty string included.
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
 * up to the Hub's own version. When that floor would sit above the Hub's version, as `1.0.0`
 * does for a Hub at `1.0.0-rc.2`, the floor is the Hub's version, so a caller at exactly the
 * Hub's version, prerelease included, is always accepted.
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
 * A reader ignores a field it does not know, so this schema strips unknown keys, and it reads a
 * missing `sender` as null. A writer always writes every field.
 */
export const versionUnsupportedSchema = z.object({
  /**
   * The range of versions the receiver accepts from its callers on this path. `*` at both ends,
   * which is not a version, means the path accepts every version, so the refusal was for a
   * missing or malformed header, or for a program the receiver does not serve. A reader prints
   * both ends as they are and never parses them.
   */
  accepted: z.object({ from: z.string(), to: z.string() }),
  code: z.literal('version_unsupported'),
  /** The receiver's program and version, in the header's format. */
  receiver: z.string(),
  /** One sentence on what to do. */
  remedy: z.string(),
  /** The header's value as it was sent, or null when the header was missing. */
  sender: z
    .string()
    .nullish()
    .transform((sender) => sender ?? null),
});

export type VersionUnsupported = z.infer<typeof versionUnsupportedSchema>;

/**
 * What a receiver accepts on a path: which programs may call it, and which of their versions.
 * `any` accepts every version, as the Agent's update call does for the Hub.
 */
export type VersionPolicy = {
  readonly receiver: Party;
  readonly callers: readonly Program[];
  readonly accepted: AcceptedRange | 'any';
};

/** The Hub's policy for every path but health: the CLI and the Agent, inside `hubWindow`. */
export function hubPolicy(hubVersion: string): VersionPolicy {
  throw new Error(`not implemented: ${hubVersion}`);
}

export type VersionDecision =
  | { readonly accepted: true; readonly sender: Party }
  | { readonly accepted: false; readonly answer: VersionUnsupported };

/**
 * Decides one request from its header value, `undefined` when the header is missing. A missing
 * or malformed header, a program the policy does not name, and a version outside the policy's
 * range are all refused.
 *
 * The remedy is one sentence. For a missing or malformed header it says to send the header as
 * `<program>/<version>`. For a program the policy does not name it names the programs the
 * receiver serves. For a caller older than the range it says to bring the caller to the
 * receiver's version. For a caller newer than the range it gives both ways out: update the
 * receiver, or bring the caller to the receiver's version. Every refusal of a header naming the
 * CLI adds that a process started before its binary was replaced, such as one serving MCP, keeps
 * sending its old version until it is started again, since after the Hub is put back such a
 * process is newer than the Hub while the CLI installed on the Node is not.
 */
export function decideVersion(header: string | undefined, policy: VersionPolicy): VersionDecision {
  throw new Error(`not implemented: ${header} ${policy.receiver.program}`);
}
