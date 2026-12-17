import { maxRunBytes } from './run.js';
import { formatParty, parseParty } from './version.js';
import type { Party } from './version.js';

// The frames of the Agent connection (ADR-0051, ADR-0054). Every frame is a text frame whose first
// word names its kind: the Hub's `hello`, `probe` and `call`, and the Agent's `reply` and `answer`.
// The shape of each never changes from the first version that ships it, so a Hub at any version and
// an Agent at any version can read each other's. A reader ignores a frame of a kind it does not
// know; every parser here answers `undefined` for a frame it cannot read and never throws.

/** The most bytes of a frame the Agent reads: the largest run call, with room for its envelope. */
export const agentFrameLimit = maxRunBytes + 4096;

/** The most bytes of a frame the Hub reads, which holds every answer. */
export const hubFrameLimit = 64 * 1024;

/** The calls the Hub makes to an Agent over the connection (ADR-0054). */
export const callNames = ['run', 'withdraw', 'status', 'inventory', 'update', 'network'] as const;

export type CallName = (typeof callNames)[number];

/**
 * The close code with which the Agent refuses the Hub's `hello`, and the Hub closes a connection
 * whose credential it no longer accepts: a policy violation.
 */
export const unauthenticatedCloseCode = 1008;

/** The reason that goes with `unauthenticatedCloseCode`. It never says which check failed. */
export const unauthenticatedCloseReason = 'unauthenticated';

/**
 * What a call or an answer leads to when the Hub gets no answer: the call never reached the Agent,
 * or it was sent and got no answer before the Hub's wait ended or the connection closed. A
 * `reason` never names a credential.
 */
export type Unanswered =
  | { readonly kind: 'not-reached'; readonly reason: string }
  | { readonly kind: 'no-answer'; readonly reason: string; readonly status?: number };

/** The outcome of one call: the Agent's answer, or why there is none. */
export type Exchange =
  | { readonly kind: 'answer'; readonly status: number; readonly body: unknown }
  | Unanswered;

// A UUID as `crypto.randomUUID` writes it, in lower case. `$` without the `m` flag matches only the
// end of the text.
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

const isUuid = (value: unknown): value is string => typeof value === 'string' && uuid.test(value);

// The text after `kind` and one space, or `undefined` when the frame is of another kind.
function rest(frame: string, kind: string): string | undefined {
  return frame.startsWith(`${kind} `) ? frame.slice(kind.length + 1) : undefined;
}

// The JSON object after `kind`, or `undefined` when there is none to read.
function objectOf(frame: string, kind: string): Record<string, unknown> | undefined {
  const text = rest(frame, kind);
  if (text === undefined) {
    return undefined;
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  return isRecord(value) ? value : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The kind a frame names by its first word, such as `call`. */
export function frameKind(frame: string): string {
  const space = frame.indexOf(' ');
  return space === -1 ? frame : frame.slice(0, space);
}

/** The Hub's first frame: its party as the `Handspike-Version` header writes it, and its credential. */
export function writeHello(hub: Party, credential: string): string {
  return `hello ${formatParty(hub)} ${credential}`;
}

/**
 * A `hello`'s party and credential, or `undefined` when the frame is no `hello` of exactly a
 * readable party and one credential. The credential is returned as sent; the caller checks it.
 * `text` is the party as sent, which the Agent hands its handlers as the Hub's name.
 */
export function parseHello(
  frame: string,
): { readonly party: Party; readonly text: string; readonly credential: string } | undefined {
  const words = rest(frame, 'hello')?.split(' ');
  if (words?.length !== 2) {
    return undefined;
  }
  const [text = '', credential = ''] = words;
  const party = parseParty(text);
  return party === undefined || credential === '' ? undefined : { credential, party, text };
}

/** A probe of ADR-0051. */
export function writeProbe(id: string): string {
  return `probe ${id}`;
}

/** The id of a probe, or `undefined` when the frame is no probe of one UUID. */
export function parseProbe(frame: string): string | undefined {
  const id = rest(frame, 'probe');
  return isUuid(id) ? id : undefined;
}

/** The reply to the probe `id`. */
export function writeReply(id: string): string {
  return `reply ${id}`;
}

/** The id of a reply, or `undefined` when the frame is no reply of one UUID. */
export function parseReply(frame: string): string | undefined {
  const id = rest(frame, 'reply');
  return isUuid(id) ? id : undefined;
}

/** A call the Hub sends: a UUID it picks, the call's name, and its body when it has one. */
export type CallFrame = { readonly id: string; readonly name: string; readonly body?: unknown };

/** Writes a call. A call with no body writes no `body` field. */
export function writeCall(call: CallFrame): string {
  return `call ${JSON.stringify(call.body === undefined ? { id: call.id, name: call.name } : call)}`;
}

/**
 * A call's id, name and body, or `undefined` when the frame is no call or holds no readable `id`.
 * The `id` is given whenever it is readable, so the Agent can answer a call whose `name` is
 * missing or not a string, which reads as `undefined`.
 */
export function parseCall(
  frame: string,
): { readonly id: string; readonly name: string | undefined; readonly body: unknown } | undefined {
  const object = objectOf(frame, 'call');
  if (object === undefined || !isUuid(object.id)) {
    return undefined;
  }
  return {
    body: object.body,
    id: object.id,
    name: typeof object.name === 'string' ? object.name : undefined,
  };
}

/** An answer the Agent sends: the call's id, an HTTP-like status, and its body when it has one. */
export type AnswerFrame = { readonly id: string; readonly status: number; readonly body?: unknown };

/** Writes an answer. An answer with no body writes no `body` field. */
export function writeAnswer(answer: AnswerFrame): string {
  return `answer ${JSON.stringify(
    answer.body === undefined ? { id: answer.id, status: answer.status } : answer,
  )}`;
}

/**
 * An answer's id, status and body, or `undefined` when the frame is no answer, holds no readable
 * `id`, or holds no status that is a whole number from 100 to 599.
 */
export function parseAnswer(
  frame: string,
): { readonly id: string; readonly status: number; readonly body: unknown } | undefined {
  const object = objectOf(frame, 'answer');
  if (object === undefined || !isUuid(object.id)) {
    return undefined;
  }
  const { status } = object;
  if (typeof status !== 'number' || !Number.isInteger(status) || status < 100 || status > 599) {
    return undefined;
  }
  return { body: object.body, id: object.id, status };
}
