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
  const value = `${party.program}/${party.version}`;
  if (parseParty(value) === undefined) {
    throw new Error(`Not a version header value: ${JSON.stringify(value)}.`);
  }
  return value;
}

/**
 * Reads a header value. The grammar is exact: a program in lower case, one `/`, and a semantic
 * version without build metadata, with nothing before or after. Returns `undefined` for anything
 * else, the empty string included, and for a major, minor, or patch number above
 * `Number.MAX_SAFE_INTEGER`, which no version of handspike reaches and `Bun.semver` cannot always
 * compare.
 */
export function parseParty(value: string): Party | undefined {
  const slash = value.indexOf('/');
  if (slash === -1) {
    return undefined;
  }
  const program = value.slice(0, slash);
  const version = value.slice(slash + 1);
  if (!isProgram(program) || !isSemanticVersion(version)) {
    return undefined;
  }
  return { program, version };
}

// Semantic versioning's grammar, build metadata excluded: no leading zeros in a number or in a
// numeric prerelease identifier. `$` without the `m` flag matches only the end of the text, so a
// trailing newline does not pass.
const semanticVersion =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*)?$/;

/** Whether text is a semantic version without build metadata, each number a safe integer. */
export function isSemanticVersion(text: string): boolean {
  const match = semanticVersion.exec(text);
  return (
    match !== null && match.slice(1, 4).every((part) => Number(part) <= Number.MAX_SAFE_INTEGER)
  );
}

/** A semantic version without build metadata, as `isSemanticVersion` accepts one. */
export const semanticVersionSchema = z
  .string()
  .refine(isSemanticVersion, 'Not a semantic version without build metadata.');

function isProgram(text: string): text is Program {
  return (programs as readonly string[]).includes(text);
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
  const match = semanticVersion.exec(hubVersion);
  if (match === null) {
    throw new Error(
      `Not a semantic version without build metadata: ${JSON.stringify(hubVersion)}.`,
    );
  }
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const floor = `${major}.${Math.max(minor - 2, 0)}.0`;
  return { from: Bun.semver.order(floor, hubVersion) > 0 ? hubVersion : floor, to: hubVersion };
}

/** Whether a version falls inside a range, prerelease order included. */
export function isAccepted(range: AcceptedRange, version: string): boolean {
  return (
    isSemanticVersion(version) &&
    Bun.semver.order(range.from, version) <= 0 &&
    Bun.semver.order(version, range.to) <= 0
  );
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
  /**
   * The one sentence for a caller the policy names but whose version falls outside its range, when
   * the receiver's own way out differs from the general one `decideVersion` gives.
   */
  readonly outsideRemedy?: (sender: Party) => string;
};

/** The Hub's policy for every path but health: the CLI and the Agent, inside `hubWindow`. */
export function hubPolicy(hubVersion: string): VersionPolicy {
  return {
    accepted: hubWindow(hubVersion),
    callers: ['cli', 'agent'],
    receiver: { program: 'hub', version: hubVersion },
  };
}

/**
 * The Agent's policy for every path but health and the update call: the Hub alone, at exactly the
 * Agent's own version, prerelease included. The Hub calls an Agent at another version only through
 * the update call (ADR-0040), so any other call from a Hub at another version is refused.
 */
export function agentPolicy(agentVersion: string): VersionPolicy {
  return {
    accepted: { from: agentVersion, to: agentVersion },
    callers: ['hub'],
    outsideRemedy: (sender) =>
      `This Agent is at version ${agentVersion} and takes every call but the update call only from a Hub at that version, so bring it to version ${sender.version} through the update call first.`,
    receiver: { program: 'agent', version: agentVersion },
  };
}

/**
 * The Agent's policy for the update call: the Hub alone, at any version, so a Hub can bring an
 * Agent at any version to its own (ADR-0040, ADR-0041). The header must still be present and well
 * formed, and must name the Hub.
 */
export function agentUpdatePolicy(agentVersion: string): VersionPolicy {
  return {
    accepted: 'any',
    callers: ['hub'],
    receiver: { program: 'agent', version: agentVersion },
  };
}

export type VersionDecision =
  | { readonly accepted: true; readonly sender: Party }
  | { readonly accepted: false; readonly answer: VersionUnsupported };

/**
 * Decides one request from its header value, `undefined` when the header is missing. A missing
 * or malformed header, a program the policy does not name, and a version outside the policy's
 * range are all refused.
 *
 * The remedy is one sentence. A policy's own `outsideRemedy` gives it for a caller outside its
 * range. Otherwise, for a missing or malformed header it says to send the header as
 * `<program>/<version>`. For a program the policy does not name it names the programs the
 * receiver serves. For a caller older than the range it says to bring the caller to the
 * receiver's version. For a caller newer than the range it gives both ways out: update the
 * receiver, or bring the caller to the receiver's version. Every refusal of a header naming the
 * CLI adds that a process started before its binary was replaced, such as one serving MCP, keeps
 * sending its old version until it is started again, since after the Hub is put back such a
 * process is newer than the Hub while the CLI installed on the Node is not.
 */
export function decideVersion(header: string | undefined, policy: VersionPolicy): VersionDecision {
  const refuse = (remedy: string): VersionDecision => ({
    accepted: false,
    answer: {
      accepted: policy.accepted === 'any' ? { from: '*', to: '*' } : policy.accepted,
      code: 'version_unsupported',
      receiver: formatParty(policy.receiver),
      remedy,
      sender: header ?? null,
    },
  });

  const sender = header === undefined ? undefined : parseParty(header);
  if (sender === undefined) {
    return refuse(
      'Send the Handspike-Version header with the value <program>/<version>, such as cli/0.6.0.',
    );
  }
  if (!policy.callers.includes(sender.program)) {
    return refuse(
      endSentence(
        sender,
        `The ${policy.receiver.program} serves only ${joinWords(policy.callers)}, so send the header as one of their versions`,
      ),
    );
  }
  if (policy.accepted === 'any' || isAccepted(policy.accepted, sender.version)) {
    return { accepted: true, sender };
  }
  return refuse(policy.outsideRemedy?.(sender) ?? outsideRemedy(sender, policy, policy.accepted));
}

function joinWords(words: readonly string[]): string {
  return words.length < 2 ? words.join('') : `${words.slice(0, -1).join(', ')} and ${words.at(-1)}`;
}

// The one sentence for a caller outside the range.
function outsideRemedy(sender: Party, policy: VersionPolicy, range: AcceptedRange): string {
  const receiver = policy.receiver;
  const tooOld = Bun.semver.order(sender.version, range.from) < 0;
  return endSentence(
    sender,
    tooOld
      ? `Bring the ${sender.program} to version ${receiver.version}, the ${receiver.program}'s version`
      : `Update the ${receiver.program} to version ${sender.version} or later, or bring the ${sender.program} to version ${receiver.version}, the ${receiver.program}'s version`,
  );
}

// Ends a remedy. The restart clause is for the CLI alone: a process of the CLI that runs on can
// send a version other than the one installed.
function endSentence(sender: Party, clause: string): string {
  const restart =
    sender.program === 'cli'
      ? ', and start again any process of the CLI started before its binary was replaced, such as one serving MCP, since it keeps sending its old version'
      : '';
  return `${clause}${restart}.`;
}
