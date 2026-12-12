import { hubOriginOf, hubUrlSchema } from '@handspike/api/credential.js';
import { nodeIdentitySchema } from '@handspike/api/identity.js';
import type { NodeIdentity } from '@handspike/api/identity.js';
import { z } from 'zod';

// The declaration `node adopt` reads: one machine, as a JSON file the operator writes (ADR-0033's
// changelog of 2026-12-02). By default the Hub places and pairs the Agent in the one account the
// declaration names, logging in as that account; `"pattern": "server"` opts into the server
// pattern, which adds the Hub's own account, its sudo rule, and root's work (ADR-0047).
// The file stands in for the Fleet configuration's declaration of a machine and the secret store's
// bootstrap credential until that work lands, so it holds the bootstrap password
// in plain text. Keys are snake_case, as in the pairing bundle, and an unknown key is refused at
// every level. The address and the accounts are checked again where the SSH executor takes them
// (ADR-0045), so a declaration the schema accepts can still be refused there.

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

export const declarationSchema = z.strictObject({
  /** The account the Agent runs as and manages. It must already exist on the machine. */
  account: z.string().min(1),
  /**
   * Where the Hub reaches the machine, as `ssh` takes it: a DNS name in lower-case ASCII, or an IP
   * address as OpenSSH writes it. The Agent listens there too.
   */
  address: z.string().min(1),
  /** The port the Agent listens at, on the declared address. */
  agent_port: port.default(defaultAgentPort),
  /**
   * The account the bootstrap credential opens, and its password, which under the server pattern
   * is also its sudo password. Without the pattern it is the managed account itself.
   */
  bootstrap: z.strictObject({
    account: z.string().min(1),
    password: z
      .string()
      .min(
        8,
        'must be at least 8 characters, since it is removed by value from every record the Hub keeps',
      ),
  }),
  /** The machine's host keys, each `<type> <base64>` as in a known_hosts line. */
  host_keys: z.array(z.string().min(1)).min(1),
  /** The origin at which the Agent and the Node's CLI reach the Hub, such as `http://hub.example.com:7420`. */
  hub_url: hubUrlSchema,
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

export type DeclarationJson = z.input<typeof declarationSchema>;

/** A machine to adopt, as the declaration states it, with defaults filled in. */
export type Declaration = {
  readonly node: NodeIdentity;
  readonly address: string;
  readonly port: number;
  readonly hostKeys: readonly string[];
  readonly bootstrap: { readonly account: string; readonly password: string };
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

/** Reads a declaration from its JSON value, or returns the schema's issues. */
export function readDeclaration(
  value: unknown,
): { ok: true; declaration: Declaration } | { ok: false; issues: readonly string[] } {
  const parsed = declarationSchema.safeParse(value);
  if (!parsed.success) {
    return {
      issues: parsed.error.issues.map(
        (issue) => `${issue.path.map(String).join('.') || '(the declaration)'}: ${issue.message}`,
      ),
      ok: false,
    };
  }
  const json = parsed.data;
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
      account: json.account,
      address: json.address,
      agentPort: json.agent_port,
      bootstrap: json.bootstrap,
      hostKeys: json.host_keys,
      hubOrigin,
      node: json.node,
      port: json.port,
      serverPattern,
      system: json.system,
    },
    ok: true,
  };
}
