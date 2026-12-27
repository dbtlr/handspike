import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { nodeName } from '@handspike/api/connection.js';
import { accountName, platform } from '@handspike/api/inventory.js';
import { FatalError } from '@loomcli/core';
import { z } from 'zod';

import { parsePublicKey } from './keys.js';

export class AccessError extends FatalError {
  override name = 'AccessError';
  static override readonly code = 'access-error';
}

export function readFleet(fleet: string): unknown {
  try {
    return JSON.parse(readFileSync(join(fleet, 'fleet.json'), 'utf8'));
  } catch {
    throw new AccessError('Cannot read fleet.json. Check --fleet and the syntax of the file.');
  }
}

// Each part is read on its own, so a mistake in another part of the file never stops a repair.
const outline = z.looseObject({
  devices: z.record(nodeName, z.string()).default({}),
  nodes: z.record(z.string(), z.unknown()),
});
const approvals = z.record(accountName, z.array(nodeName));
const logins = z
  .strictObject({
    accounts: approvals,
    // It becomes an argument of ssh, which must read it as a destination and nothing else.
    address: z.string().regex(/^[A-Za-z0-9_[][^\s@]*$/u),
    connectAs: accountName,
    default: accountName,
  })
  .refine((ssh) => Object.hasOwn(ssh.accounts, ssh.default), {
    message: 'The default login must be one of the accounts.',
    path: ['default'],
  });
const machine = z.looseObject({ os: platform, ssh: logins });

/** What one Node's definition approves. Each account maps a key's id to its device's name. */
export type Declaration = {
  accounts: Record<string, Record<string, string>>;
  address: string;
  connectAs: string;
  default: string;
  os: z.infer<typeof platform>;
};

function parse<T>(schema: z.ZodType<T>, value: unknown, where: string): T {
  const result = schema.safeParse(value);
  if (result.success) {
    return result.data;
  }
  // Name the place and the rule, never the value.
  const [issue] = result.error.issues;
  const path = [where, ...(issue?.path ?? [])].filter(Boolean).join('.');
  throw new AccessError(`Fix ${path} in fleet.json. ${issue?.message ?? ''}`.trim());
}

/** A Node's own definition, or undefined when it has none with an ssh part. */
function definitionOf(nodes: Record<string, unknown>, node: string) {
  const definition = z
    .looseObject({ ssh: z.unknown().refine((ssh) => ssh !== undefined) })
    .safeParse(Object.hasOwn(nodes, node) ? nodes[node] : undefined);
  return definition.data;
}

/** The address of a Node and the account to log in to: its default, or the one that is named. */
export function declareLogin(raw: unknown, node: string, named: string | undefined) {
  const { nodes } = parse(outline.pick({ nodes: true }), raw, '');
  const definition = definitionOf(nodes, node);
  if (!definition) {
    throw new AccessError(`Define ${node} and its ssh part in fleet.json.`);
  }
  const ssh = parse(logins, definition.ssh, `nodes.${node}.ssh`);
  const account = named ?? ssh.default;
  if (!Object.hasOwn(ssh.accounts, account)) {
    const allowed = Object.keys(ssh.accounts).toSorted().join(', ');
    throw new AccessError(
      `The account ${account} is not listed for logins to ${node}. Use one of: ${allowed}.`,
    );
  }
  return { account, address: ssh.address };
}

export function declare(raw: unknown, node: string): Declaration {
  const { devices, nodes } = parse(outline, raw, '');
  const definition = definitionOf(nodes, node);
  if (!definition) {
    throw new AccessError(
      `Restore the definition of ${node} and its ssh part in fleet.json. To retire access, empty its device lists instead.`,
    );
  }
  const { os, ssh } = parse(machine, definition, `nodes.${node}`);
  const names = new Map<string, string>();
  const keys = new Map<string, string>();
  for (const [name, text] of Object.entries(devices)) {
    const key = parsePublicKey(text);
    if (!key) {
      throw new AccessError(
        `Fix devices.${name} in fleet.json. Use one public key, its type and data, without options.`,
      );
    }
    const other = names.get(key.id);
    if (other) {
      throw new AccessError(`Devices ${other} and ${name} in fleet.json have the same key.`);
    }
    names.set(key.id, name);
    keys.set(name, key.id);
  }
  const accounts = Object.fromEntries(
    Object.entries(ssh.accounts).map(([account, approved]) => [
      account,
      Object.fromEntries(
        approved.map((name) => {
          const id = keys.get(name);
          if (!id) {
            throw new AccessError(
              `Add device ${name} to devices in fleet.json, or remove it from ${account}.`,
            );
          }
          return [id, name];
        }),
      ),
    ]),
  );
  return { accounts, address: ssh.address, connectAs: ssh.connectAs, default: ssh.default, os };
}
