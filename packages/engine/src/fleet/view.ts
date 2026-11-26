import type { Host } from './schema.js';

/** One host as `handspike host list` and `handspike host show` print it. */
export type HostRow = {
  name: string;
  os: string;
  roles: string[];
  access: string;
  lifecycle: string;
  ssh: string;
  harnesses: string[];
  tags: string[];
  notes: string;
  /** True for the host this machine identifies as. */
  self: boolean;
};

export function hostRow(host: Host, self: string | undefined): HostRow {
  return {
    name: host.name,
    os: host.os,
    roles: host.roles,
    access: host.access,
    lifecycle: host.lifecycle,
    ssh: host.ssh ?? 'local',
    harnesses: host.harnesses,
    tags: host.tags,
    notes: host.notes ?? '',
    self: host.name === self,
  };
}

/** Joins a list for a table cell or a record line. */
export const joined = (values: readonly string[]): string => values.join(', ');
