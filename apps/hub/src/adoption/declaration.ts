import { hubOriginOf, hubUrlSchema } from '@handspike/api/credential.js';
import { nodeIdentitySchema } from '@handspike/api/identity.js';
import type { NodeIdentity } from '@handspike/api/identity.js';
import { sudoPasswordSchema } from '@handspike/api/sudo.js';
import { needsFactsSchema } from '@handspike/engine/inventory/schema.js';
import { z } from 'zod';

// A JSON file declares one machine. Inspection needs only the SSH settings (ADR-0049).
// Adoption (ADR-0033) places and pairs the Agent by default in the one account the
// declaration names, logging in as that account; `"pattern": "server"` opts into the server
// pattern, which adds the Hub's own account, its sudo rule, and root's work (ADR-0047).
// The file stands in for the Fleet configuration's declaration of a machine until that work lands.
// It names the bootstrap account and never holds its password, which `node adopt` and
// `node inspect` read from their standard input (ADR-0053), so the password is never in a file
// (ADR-0045). Keys are snake_case, and an unknown key is refused at every level. The address and
// the accounts are checked again where the SSH executor takes them (ADR-0045), so a declaration
// the schema accepts can still be refused there.

/** The port `ssh` reaches a machine at when the declaration names none. */
export const defaultSshPort = 22;

/** The port the Agent listens at when the declaration names none, the Agent's own default port. */
export const defaultAgentPort = 7421;

/** The Hub's own account on every machine it adopts under the server pattern (ADR-0033). */
export const hubAccount = 'handspike';

/** The operating systems adoption knows, as ADR-0033's declaration states a machine's. */
export const systems = ['linux', 'macos'] as const;

export type System = (typeof systems)[number];

const port = z.number().int().min(1).max(65535);

const declarationFields = z.strictObject({
  /** The account the Agent runs as and manages. It must already exist on the machine. */
  account: z.string().min(1),
  /**
   * Where the Hub reaches the machine, as `ssh` takes it: a DNS name in lower-case ASCII, or an IP
   * address as OpenSSH writes it.
   */
  address: z.string().min(1),
  /**
   * The port the Agent's listener takes on the loopback address, `127.0.0.1`, not on the declared
   * address: it serves only health, to the machine itself (ADR-0054).
   */
  agent_port: port.default(defaultAgentPort),
  /**
   * The account the bootstrap credential opens. Without the server pattern it is the managed
   * account itself. Its password comes on the command's standard input.
   */
  bootstrap: z.strictObject({ account: z.string().min(1) }),
  /** The machine's host keys, each `<type> <base64>` as in a known_hosts line. */
  host_keys: z.array(z.string().min(1)).min(1),
  /**
   * The HTTPS origin at which the Agent and the Node's CLI reach the Hub, such as
   * `https://hub.example.com:7420`, one of the names the Hub's `serve` issues its certificate for.
   */
  hub_url: hubUrlSchema,
  /** Additional checks for the inspection before adoption. */
  needs_facts: needsFactsSchema.optional(),
  /** The Node identity the machine becomes, such as `node-a`. */
  node: nodeIdentitySchema,
  /**
   * The pattern the machine opts into: `server` for ADR-0033's server pattern. Omitted, the Hub
   * logs in as the managed account and places and pairs the Agent there, with no root.
   */
  pattern: z.literal('server').optional(),
  /** The port `ssh` reaches the machine at. */
  port: port.default(defaultSshPort),
  /** The machine's operating system. A machine whose build target is of another one is refused. */
  system: z.enum(systems),
});

const sshFields = declarationFields.pick({
  address: true,
  bootstrap: true,
  host_keys: true,
  needs_facts: true,
  port: true,
});

export const declarationSchema = declarationFields;
export type DeclarationJson = z.input<typeof declarationSchema>;
const inspectionSchema = sshFields;

/** The bootstrap password's least length, since it is removed by value from every record. */
export const bootstrapPasswordMinimum = 8;

/**
 * The issue a declaration that still holds the bootstrap password is refused with. It names the
 * field, never its value.
 */
const passwordFieldIssue =
  'bootstrap.password: the declaration no longer holds the bootstrap password; remove it from the file and give it to the command on standard input';

// Whether the declaration's JSON still holds a `bootstrap.password`, which ADR-0053 moved out.
function holdsPassword(value: unknown): boolean {
  if (typeof value !== 'object' || value === null || !('bootstrap' in value)) {
    return false;
  }
  const { bootstrap } = value;
  return typeof bootstrap === 'object' && bootstrap !== null && 'password' in bootstrap;
}

// Checks travel as arguments. Refuse a declaration that repeats the secret in one of them.
function checksHoldPassword(checks: readonly string[] | undefined, password: string): boolean {
  return checks?.some((fact) => fact.includes(password)) ?? false;
}

const checkIssue = 'needs_facts: an inspection check contains the bootstrap password';

export type InspectionDeclaration = {
  readonly address: string;
  readonly port: number;
  readonly hostKeys: readonly string[];
  readonly bootstrap: { readonly account: string; readonly password: string };
  readonly needsFacts?: readonly string[];
};

function inspectionOf(
  json: z.output<typeof inspectionSchema>,
  password: string,
): InspectionDeclaration {
  return {
    address: json.address,
    bootstrap: { account: json.bootstrap.account, password },
    hostKeys: json.host_keys,
    ...(json.needs_facts === undefined ? {} : { needsFacts: json.needs_facts }),
    port: json.port,
  };
}

/**
 * Inspect with just the SSH settings, or use an adoption declaration unchanged, with the bootstrap
 * `password` the command read from its standard input.
 */
export function readInspectionDeclaration(
  value: unknown,
  password: string,
): DeclarationRead<InspectionDeclaration> {
  if (holdsPassword(value)) {
    return { issues: [passwordFieldIssue], ok: false };
  }
  const full = typeof value === 'object' && value !== null && 'node' in value;
  const parsed = (full ? declarationSchema : inspectionSchema).safeParse(value);
  if (!parsed.success) {
    return { issues: declarationIssues(parsed.error), ok: false };
  }
  if (checksHoldPassword(parsed.data.needs_facts, password)) {
    return { issues: [checkIssue], ok: false };
  }
  return { declaration: inspectionOf(parsed.data, password), ok: true };
}

// An unknown key can itself be a secret. Only show the enclosing, known field.
function declarationIssues(error: z.ZodError): string[] {
  return error.issues.map((issue) => {
    const path = issue.path.map(String).join('.') || '(the declaration)';
    const reason = issue.code === 'unrecognized_keys' ? 'contains an unknown field' : issue.message;
    return `${path}: ${reason}`;
  });
}

export type DeclarationRead<T> =
  | { ok: true; declaration: T }
  | { ok: false; issues: readonly string[] };

/** A machine to adopt, as the declaration states it, with defaults filled in. */
export type Declaration = InspectionDeclaration & {
  readonly node: NodeIdentity;
  readonly account: string;
  /** The Hub's origin, as `hubOriginOf` writes it. */
  readonly hubOrigin: string;
  readonly agentPort: number;
  readonly system: System;
  /**
   * Whether the machine opts into the server pattern (ADR-0033): the Hub's own account and sudo
   * rule, root's checked copy of the executor, and a service root installs. Otherwise the Hub logs
   * in as `account` alone and runs only that account's own copy of the executor (ADR-0045).
   */
  readonly serverPattern: boolean;
};

/**
 * Reads a declaration from its JSON value, with the bootstrap `password` the command read from its
 * standard input, or returns the issues.
 */
export function readDeclaration(value: unknown, password: string): DeclarationRead<Declaration> {
  if (holdsPassword(value)) {
    return { issues: [passwordFieldIssue], ok: false };
  }
  const parsed = declarationSchema.safeParse(value);
  if (!parsed.success) {
    return { issues: declarationIssues(parsed.error), ok: false };
  }
  const json = parsed.data;
  if (checksHoldPassword(json.needs_facts, password)) {
    return { issues: [checkIssue], ok: false };
  }
  const hubOrigin = hubOriginOf(json.hub_url);
  if (hubOrigin === undefined) {
    return { issues: ['hub_url: not an origin'], ok: false };
  }
  const serverPattern = json.pattern === 'server';
  if (!serverPattern && json.bootstrap.account !== json.account) {
    return {
      issues: [
        `bootstrap.account: without the server pattern the Hub logs in as ${json.account}, the account it manages, so the bootstrap credential must be that account's; declare "pattern": "server" to set up the Hub's own access through ${json.bootstrap.account}`,
      ],
      ok: false,
    };
  }
  if (json.account === hubAccount) {
    return {
      issues: [`account: the Agent cannot manage ${hubAccount}, the Hub's own account`],
      ok: false,
    };
  }
  // Only by name here: the Agent's `pair` refuses UID 0 itself, which covers root by another name.
  if (json.account === 'root') {
    return { issues: ['account: the Agent never runs as root'], ok: false };
  }
  return {
    declaration: {
      ...inspectionOf(json, password),
      account: json.account,
      agentPort: json.agent_port,
      hubOrigin,
      node: json.node,
      serverPattern,
      system: json.system,
    },
    ok: true,
  };
}

/** What the bootstrap password on standard input reads as: the password, or why it is refused. */
export type PasswordRead = { ok: true; password: string } | { ok: false; issue: string };

/**
 * Reads the bootstrap password from the text of the command's standard input: its one line, with
 * one line ending removed. A password that is empty, shorter than `bootstrapPasswordMinimum`, longer
 * than 255 bytes, or followed by another line is refused. The issue never quotes the text.
 */
export function bootstrapPasswordFrom(text: string): PasswordRead {
  const password = text.replace(/\r?\n$/u, '');
  if (!sudoPasswordSchema.safeParse(password).success) {
    return {
      issue:
        'standard input must hold the bootstrap password as one line of at most 255 bytes, and nothing else',
      ok: false,
    };
  }
  if (password.length < bootstrapPasswordMinimum) {
    return {
      issue: `the bootstrap password must be at least ${String(bootstrapPasswordMinimum)} characters, since it is removed by value from every record the Hub keeps`,
      ok: false,
    };
  }
  return { ok: true, password };
}
