import { readIdentity, writeIdentity } from '@handspike/engine/fleet/identity.js';
import { loadFleet, locateRepo, writeHost } from '@handspike/engine/fleet/repo.js';
import { hostSchema } from '@handspike/engine/fleet/schema.js';
import type { ActionHandler } from '@loomcli/core';

import type { add } from '../commands/host.js';

export const addHost: ActionHandler<typeof add> = async ({ args, host, options, out }) => {
  const fleet = await loadFleet(locateRepo(options.repo, host.cwd));
  if (fleet.hosts.some((h) => h.name === args.name)) {
    out.fatal(
      `Host "${args.name}" already exists. Edit fleet/hosts/${args.name}.yaml to change it.`,
    );
  }
  const roles = fleet.roles.map((r) => r.name);
  const unknown = options.role.filter((r) => !roles.includes(r));
  if (unknown.length > 0) {
    out.fatal(
      `Unknown roles: ${unknown.join(', ')}. Add fleet/roles/<role>.yaml first. Known roles: ${roles.join(', ') || 'none'}.`,
    );
  }
  if (options.this) {
    const current = await readIdentity(host.home);
    if (current !== undefined && current !== args.name) {
      out.fatal(
        `This machine already identifies as "${current}". Remove ~/.config/handspike/host to rename it.`,
      );
    }
  }
  const parsed = hostSchema.safeParse({
    name: args.name,
    os: options.os,
    roles: options.role,
    access: options.access,
    lifecycle: options.lifecycle,
    ssh: options.ssh,
    harnesses: options.harness,
    tags: options.tag,
    notes: options.notes,
  });
  if (!parsed.success) {
    return out.fatal(
      `Invalid host: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}.`,
    );
  }
  const written = await writeHost(fleet.repo, parsed.data);
  await out.success(`Wrote ${written}.`);
  if (options.this) {
    await out.success(
      `This machine now identifies as ${args.name} (${await writeIdentity(host.home, args.name)}).`,
    );
  }
};
