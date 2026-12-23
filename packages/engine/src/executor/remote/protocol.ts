import { z } from 'zod';

// The protocol between an executor that acts on another machine and the `executor` command that
// serves the local executor there. The SSH executor on the Hub is its first client.
//
// Each message is one JSON object on one line of UTF-8, ended by a newline. JSON escapes a
// newline inside a string, so a name that holds one cannot split a message. Bytes travel as
// base64. The server sends `hello` first and then only answers. The client sends calls, each with
// an `id` of its own choosing that no call still pending uses, and may send the next before the
// last is answered. The server answers each call exactly once, in any order.
//
// The client checks each call with `callSchema` before it sends it, so a call the server would
// refuse rejects alone, as it would locally, and never ends the session.
//
// The server reads calls with `callSchema`, which rejects a field it does not know. The
// client reads `hello` and each answer as a reader of a response, ignoring a field it does not
// know, and checks an answer's `value` with the schema for the method of the call it answers
// (`valueSchemas`).
//
// A line that is not a message the reader accepts ends the session. The server never echoes or
// records such a line, since the line that comes before the protocol may be a password meant for
// `sudo`. When the client's stream ends, as on closing or cancelling, the server ends
// every program it started, as cancelling a run does, answers every pending call, and exits once
// they have all ended. A call still pending when the server's stream ends rejects, as it does when
// the connection is lost.

/** The first message the server sends, before it reads any call. */
export const helloSchema = z.object({
  kind: z.literal('hello'),
  /** The handspike version of the build serving. The client stops unless it is its own. */
  version: z.string(),
  /** The home of the account the server acts as, as `executorPath` gives it. */
  home: z.string(),
});
export type Hello = z.infer<typeof helloSchema>;

/** Bytes, as base64 of the standard alphabet with padding. */
export const bytesSchema = z.strictObject({ base64: z.base64() });

/** Text is sent as a string and written as UTF-8; bytes are sent as base64. */
const contentSchema = z.union([z.string(), bytesSchema]);

const id = z.number().int().nonnegative();
const followSchema = z.strictObject({ follow: z.boolean().optional() }).optional();

/**
 * One call of an Executor method, with the method's arguments as the Executor contract names them
 * (packages/engine/src/executor/executor.ts). A path is passed as given: the server applies the
 * path rule, so a path that fails it rejects there as it would locally.
 */
export const callSchema = z.discriminatedUnion('method', [
  z.strictObject({
    id,
    method: z.literal('run'),
    program: z.string(),
    args: z.array(z.string()),
    options: z
      .strictObject({
        timeoutMs: z.number().positive().optional(),
        isolated: z.boolean().optional(),
        cwd: z.string().optional(),
        input: z.string().optional(),
        /**
         * `options.env` as name and value pairs, in order, so that every name, `__proto__`
         * included, reaches the far executor's `run` as an own property, as a local caller's
         * would. What the program then sees is the far executor's, as the Executor contract says.
         */
        env: z.array(z.tuple([z.string(), z.string()])).optional(),
      })
      .optional(),
  }),
  z.strictObject({
    id,
    method: z.literal('readFile'),
    path: z.string(),
    options: z.strictObject({ maxBytes: z.number().int().nonnegative().optional() }).optional(),
  }),
  z.strictObject({
    id,
    method: z.literal('pairingProof'),
    state: z.string(),
    challenge: z.string().regex(/^[0-9a-f]{64}$/u),
  }),
  z.strictObject({ id, method: z.literal('stat'), path: z.string(), options: followSchema }),
  z.strictObject({ id, method: z.literal('temporaryDirectory') }),
  z.strictObject({ id, method: z.literal('list'), path: z.string() }),
  z.strictObject({
    id,
    method: z.literal('physicalPath'),
    path: z.string(),
    options: followSchema,
  }),
  z.strictObject({
    id,
    method: z.literal('writeFile'),
    path: z.string(),
    content: contentSchema,
    /** Passed to the local executor as given, as a local caller's mode is. */
    mode: z.number().int().nonnegative(),
  }),
  z.strictObject({
    id,
    method: z.literal('guardedChange'),
    path: z.string(),
    expected: z
      .union([
        z.strictObject({ sha256: z.string(), mode: z.number().int().nonnegative() }),
        z.strictObject({ targetHash: z.string() }),
      ])
      .nullable(),
    next: z
      .union([
        z.strictObject({ content: contentSchema, mode: z.number().int().nonnegative() }),
        z.strictObject({ target: z.string() }),
      ])
      .nullable(),
    backup: z.string().optional(),
  }),
  z.strictObject({ id, method: z.literal('writeLink'), path: z.string(), target: z.string() }),
  z.strictObject({ id, method: z.literal('unlink'), path: z.string() }),
  z.strictObject({ id, method: z.literal('copy'), from: z.string(), to: z.string() }),
  z.strictObject({ id, method: z.literal('move'), from: z.string(), to: z.string() }),
  z.strictObject({ id, method: z.literal('remove'), path: z.string() }),
]);
export type Call = z.infer<typeof callSchema>;

const fileInfoSchema = z.object({
  type: z.enum(['file', 'directory', 'symlink', 'other']),
  mode: z.number().int().nonnegative(),
  size: z.number().int().nonnegative(),
  linkTarget: z.string().nullable(),
});

/**
 * What each method's answer carries as `value`: what the method resolves, in JSON. `readFile`
 * gives bytes or null, `run` gives its result or null where the method resolves `undefined`, and
 * the methods that resolve nothing give null.
 */
export const valueSchemas = {
  run: z.object({ code: z.number().int(), stdout: z.string(), stderr: z.string() }).nullable(),
  // One line holds at most `lineLimit` bytes (lines.ts), so a file read or written in one call is
  // at most about 190 MiB.
  readFile: z.object({ base64: z.base64() }).nullable(),
  pairingProof: z
    .string()
    .regex(/^[0-9a-f]{64}$/u)
    .nullable(),
  stat: fileInfoSchema.nullable(),
  temporaryDirectory: z.string(),
  list: z.array(z.string()).nullable(),
  physicalPath: z.string(),
  guardedChange: z.null(),
  writeLink: z.null(),
  unlink: z.null(),
  writeFile: z.null(),
  copy: z.null(),
  move: z.null(),
  remove: z.null(),
} satisfies Record<Call['method'], z.ZodType>;

/**
 * Why a call rejected: the error's message and, when it has one, its Node.js error code, such as
 * `EACCES`, so a formula that tells errors apart by code sees the same code as it would locally.
 */
export const failureSchema = z.object({
  message: z.string(),
  code: z.string().optional(),
});

/** The answer to one call. Its `value` is checked against `valueSchemas` for the call's method. */
export const answerSchema = z.union([
  z.object({ id, ok: z.literal(true), value: z.unknown() }),
  z.object({ id, ok: z.literal(false), error: failureSchema }),
]);
export type Answer = z.infer<typeof answerSchema>;
