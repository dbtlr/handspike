import {
  accessModes,
  harnessNames,
  lifecycles,
  operatingSystems,
} from '@handspike/engine/fleet/schema.js';
import { joined } from '@handspike/engine/fleet/view.js';
import type { HostRow } from '@handspike/engine/fleet/view.js';
import { Command } from '@loomcli/core';
import { records } from '@loomcli/plugins/records';
import { table } from '@loomcli/plugins/table';
import { oneOf } from '@loomcli/validators';

import { addHost } from '../actions/host-add.js';
import { listHosts } from '../actions/host-list.js';
import { showHost } from '../actions/host-show.js';

export const list = new Command('list', { description: 'List every host in the fleet.' })
  .alias('ls')
  .rows<HostRow>({
    views: {
      table: table({
        columns: [
          { key: 'self', header: '', format: (self) => (self ? '*' : '') },
          { key: 'name', header: 'HOST' },
          { key: 'os', header: 'OS' },
          { key: 'roles', header: 'ROLES', format: joined },
          { key: 'access', header: 'ACCESS' },
          { key: 'lifecycle', header: 'LIFECYCLE' },
          { key: 'ssh', header: 'SSH' },
        ],
      }),
    },
  })
  .action(listHosts);

export const show = new Command('show', { description: 'Show one host. Defaults to this machine.' })
  .argument('name', { description: 'The host to show. Omit it for this machine.' })
  .rows<HostRow>({
    views: {
      records: records({
        identifier: 'name',
        fields: [
          'name',
          'os',
          { key: 'roles', format: joined },
          'access',
          'lifecycle',
          'ssh',
          { key: 'harnesses', format: joined },
          { key: 'tags', format: joined },
          'notes',
        ],
      }),
    },
  })
  .action(showHost);

export const add = new Command('add', { description: 'Register a host in fleet/hosts.' })
  .argument('name', { description: 'The host name, such as node-a.', required: true })
  .option('os', {
    type: 'string',
    required: true,
    validate: oneOf(operatingSystems),
    description: 'The operating system.',
  })
  .option('role', {
    type: 'string',
    multiple: true,
    description: 'A role from fleet/roles. Repeat for several.',
  })
  .option('access', {
    type: 'string',
    default: 'admin',
    validate: oneOf(accessModes),
    description: 'admin when sudo is available.',
  })
  .option('lifecycle', {
    type: 'string',
    default: 'long-lived',
    validate: oneOf(lifecycles),
    description: 'How long the host lives.',
  })
  .option('ssh', { type: 'string', description: 'user@address for a remote host.' })
  .option('harness', {
    type: 'string',
    multiple: true,
    validate: oneOf(harnessNames),
    description: 'An agent harness on the host. Repeat for several.',
  })
  .option('tag', {
    type: 'string',
    multiple: true,
    description: 'A tag that agents/ rules and skills can target. Repeat for several.',
  })
  .option('notes', { type: 'string', description: 'Free text about the host.' })
  .option('this', { type: 'boolean', description: 'Mark this machine as the new host.' })
  .action(addHost);

export const hostCommand = new Command('host', { description: 'Inspect and register fleet hosts.' })
  .command(list)
  .command(show)
  .command(add);
