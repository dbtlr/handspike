import { z } from 'zod';

/** A fleet name: lowercase letters, digits, and inner hyphens. Used for hosts, roles, and layers. */
export const fleetName = z
  .string()
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, 'Use lowercase letters, digits, and inner hyphens.');

export const operatingSystems = ['darwin', 'debian'] as const;
export const accessModes = ['admin', 'user'] as const;
export const lifecycles = ['long-lived', 'ephemeral'] as const;
export const harnessNames = ['claude', 'codex', 'opencode', 'grok', 'antigravity'] as const;
/**
 * The grants the Hub knows (ADR-0015, ADR-0046): what a Node's CLI may ask of the Hub beyond reading
 * its own Node. `apply` lets it apply the Hub's plan to its own Node.
 */
export const grantNames = ['apply'] as const;

export type GrantName = (typeof grantNames)[number];

/** One host in the fleet, as `fleet/hosts/<name>.yaml` declares it. */
export const hostSchema = z.strictObject({
  name: fleetName,
  os: z.enum(operatingSystems),
  roles: z.array(fleetName).default([]),
  access: z.enum(accessModes).default('admin'),
  lifecycle: z.enum(lifecycles).default('long-lived'),
  /** `user@address` for a remote host; omitted for a controller's own machine. */
  ssh: z.string().min(1).optional(),
  harnesses: z.array(z.enum(harnessNames)).default([]),
  /** Free labels that `targets.tags` in `agents/` matches, such as `agent-runner` (ADR-0023). */
  tags: z.array(fleetName).default([]),
  /** The grants the Node holds, until scopes carry them (ADR-0046). A name outside `grantNames` is invalid. */
  grants: z.array(z.enum(grantNames)).default([]),
  /**
   * Seconds between the Agent's check-ins, which the Hub names to the Agent (ADR-0043); omitted or
   * empty for the interval of the Agent's service command. Any number parses, so a bad one costs
   * only this Node its interval: the Hub warns of one that is not a whole number from 10 seconds to
   * one day and names nothing about the interval for the Node.
   */
  // Not `z.number()`, which refuses the infinities and NaN that YAML reads as numbers.
  checkInInterval: z
    .custom<number>((value) => typeof value === 'number', 'Expected a number.')
    .nullable()
    .optional(),
  notes: z.string().optional(),
});

export type Host = z.output<typeof hostSchema>;

/** One role, as `fleet/roles/<name>.yaml` declares it. Its layer is `layers/role-<name>`. */
export const roleSchema = z.strictObject({
  name: fleetName,
  description: z.string().optional(),
});

export type Role = z.output<typeof roleSchema>;
