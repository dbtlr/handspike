import { z } from 'zod';

/** A fleet name: lowercase letters, digits, and inner hyphens. Used for hosts, roles, and layers. */
export const fleetName = z
  .string()
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, 'Use lowercase letters, digits, and inner hyphens.');

export const operatingSystems = ['darwin', 'debian'] as const;
export const accessModes = ['admin', 'user'] as const;
export const lifecycles = ['long-lived', 'ephemeral'] as const;
export const harnessNames = ['claude', 'codex', 'opencode', 'grok', 'antigravity'] as const;

/** One host in the fleet, as `fleet/hosts/<name>.yaml` declares it (ADR-0008). */
export const hostSchema = z.strictObject({
  name: fleetName,
  os: z.enum(operatingSystems),
  roles: z.array(fleetName).default([]),
  access: z.enum(accessModes).default('admin'),
  lifecycle: z.enum(lifecycles).default('long-lived'),
  /** `user@address` for a remote host; omitted for a controller's own machine. */
  ssh: z.string().min(1).optional(),
  harnesses: z.array(z.enum(harnessNames)).default([]),
  /** Free labels that `targets.tags` in `agents/` matches, such as `agent-runner` (ADR-0013). */
  tags: z.array(fleetName).default([]),
  notes: z.string().optional(),
});

export type Host = z.output<typeof hostSchema>;

/** One role, as `fleet/roles/<name>.yaml` declares it. Its layer is `layers/role-<name>`. */
export const roleSchema = z.strictObject({
  name: fleetName,
  description: z.string().optional(),
});

export type Role = z.output<typeof roleSchema>;
