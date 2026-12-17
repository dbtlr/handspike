import { nodeIdentitySchema } from '@handspike/api/identity.js';
import { declaredPath } from '@handspike/engine/executor/path.js';
import { accountName } from '@handspike/engine/formulas/adoption/shared.js';
import { agentStateUnderHome } from '@handspike/service/state-folder.js';
import { z } from 'zod';

import { defaultSshPort, hubAccount } from '../adoption/declaration.js';
import type { DeclarationRead } from '../adoption/declaration.js';
import { knownHostsName, normalHostKey } from '../ssh/known-hosts.js';
import { canonicalIdentity } from '../ssh/options.js';

export const accessSshSchema = z.strictObject({
  address: z.string(),
  administrator: accountName,
  agent_state: z.string().default(`~/${agentStateUnderHome}`),
  host_keys: z.array(z.string()).min(1),
  managed_account: accountName,
  port: z.number().int().min(1).max(65535).default(defaultSshPort),
});

// A public key, optionally with a local comment. Publish only the key and the declared device name.
export const publicKey =
  /^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(?:256|384|521)|sk-(?:ssh-ed25519|ecdsa-sha2-nistp256)@openssh\.com)[ \t]+([A-Za-z0-9+/]+={0,2})(?:[ \t]+[^\r\n]*)?$/u;
const device = z.strictObject({
  device: nodeIdentitySchema,
  key: z
    .string()
    .regex(publicKey)
    .transform((line) => line.replace(publicKey, '$1 $2')),
  revoke: z.boolean().optional(),
});

const server = z.strictObject({ node: nodeIdentitySchema, ssh: accessSshSchema.optional() });
const recipe = z.strictObject({
  account: accountName,
  create: z.boolean().default(false),
  keys: z.array(device),
  mode: z.enum(['additive', 'exact']).default('additive'),
  pattern: z.literal('server'),
  servers: z.array(server).min(1),
});

export type AccessRecipe = z.infer<typeof recipe>;
export type AccessSsh = z.infer<typeof accessSshSchema>;

/** Parse an explicit selection. No input values from a rejected recipe reach diagnostics. */
export function readRecipe(value: unknown): DeclarationRead<AccessRecipe> {
  const parsed = recipe.safeParse(value);
  if (!parsed.success) {
    return {
      issues: parsed.error.issues.map(
        (issue) =>
          `Check ${issue.path.join('.') || 'the recipe'} against the server access declaration.`,
      ),
      ok: false,
    };
  }
  const declaration = parsed.data;
  const { account, keys, servers } = declaration;
  if (
    new Set(servers.map(({ node }) => node)).size !== servers.length ||
    new Set(keys.map((key) => key.device)).size !== keys.length
  ) {
    return { issues: ['Name each Node and each device once.'], ok: false };
  }
  if (account === 'root' || account === hubAccount) {
    return { issues: ['Choose an additional account, separate from root and the Hub.'], ok: false };
  }
  const endpoints = new Set<string>();
  const hostKeys = new Set<string>();
  for (const { ssh: route } of servers) {
    if (!route) {
      continue;
    }
    if (new Set([account, 'root', route.administrator, route.managed_account]).size !== 4) {
      return {
        issues: [
          'The administrator, managed account, root and additional account must be separate.',
        ],
        ok: false,
      };
    }
    try {
      route.address = canonicalIdentity(route.address);
      route.host_keys = route.host_keys.map(normalHostKey);
      route.agent_state = declaredPath(route.agent_state);
    } catch {
      return { issues: ['Check the SSH address, host keys and Agent state path.'], ok: false };
    }
    const endpoint = knownHostsName(route.address, route.port);
    if (endpoints.has(endpoint) || route.host_keys.some((key) => hostKeys.has(key))) {
      return {
        issues: ['Two Nodes name the same SSH endpoint or host key. Check the selection.'],
        ok: false,
      };
    }
    endpoints.add(endpoint);
    for (const key of route.host_keys) {
      hostKeys.add(key);
    }
  }
  return { declaration, ok: true };
}
