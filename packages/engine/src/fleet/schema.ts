import { z } from 'zod';

/** A fleet name: lowercase letters, digits, and inner hyphens. Used for Node identities and tags. */
export const fleetName = z
  .string()
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, 'Use lowercase letters, digits, and inner hyphens.');

export const operatingSystems = ['darwin', 'debian'] as const;
export const accessModes = ['admin', 'user'] as const;
export const lifecycles = ['long-lived', 'ephemeral'] as const;
/**
 * The grants the Hub knows (ADR-0015, ADR-0046): what a Node's CLI may ask of the Hub beyond reading
 * its own Node. `apply` lets it apply the Hub's plan to its own Node.
 */
export const grantNames = ['apply'] as const;

export type GrantName = (typeof grantNames)[number];

export const grantList = z
  .array(z.enum([...grantNames, '!apply']))
  .refine(
    (grants) => !(grants.includes('apply') && grants.includes('!apply')),
    'A scope cannot both give and remove apply.',
  );

export const packageUpdateInterval = z
  .int()
  .positive()
  .max(Math.floor(Number.MAX_SAFE_INTEGER / 1000));

/** One host in the fleet, as `fleet/hosts/<name>.yaml` declares it. */
export const hostSchema = z.strictObject({
  name: fleetName,
  os: z.enum(operatingSystems),
  access: z.enum(accessModes).default('admin'),
  lifecycle: z.enum(lifecycles).default('long-lived'),
  /** `user@address` for a remote host; omitted for a controller's own machine. */
  ssh: z.string().min(1).optional(),
  /** Free labels that group Nodes (ADR-0005), such as `agent-runner`. */
  tags: z.array(fleetName).default([]),
  /** The Node scope also includes layers/host-<name>/grants.yaml. */
  grants: grantList.default([]),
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
  packageUpdateInterval: packageUpdateInterval.optional(),
  notes: z.string().optional(),
});

export type Host = z.output<typeof hostSchema>;
