import { Command } from '@loomcli/core';

import { defaultListen, serveHub, servingNameSchema } from '../actions/serve.js';
import { buildsOption } from './builds-option.js';
import { databaseOption } from './database-option.js';
import { fleetOption } from './fleet-option.js';
import { updateBoundOptions } from './update-options.js';

export const serveCommand = new Command('serve', {
  description:
    "Run the Hub service: its HTTP API over its database, served only over TLS with a certificate the Hub's trust anchor signed, and the work of node apply, node update, node inventory --refresh, and procedure run, which those commands hand it on a Unix socket in the serve folder beside the database. One Hub serves a database: a second serve on it fails.",
})
  .option('listen', {
    default: defaultListen,
    description: 'The address to listen on, as host:port.',
    env: 'HANDSPIKE_HUB_LISTEN',
    type: 'string',
  })
  .option('name', {
    description:
      'A DNS name or an IP address callers reach the Hub at, which its serving certificate names. Give it once for each. Defaults to the listen host, unless that is a wildcard address. The environment variable takes a comma-separated list.',
    env: 'HANDSPIKE_HUB_NAMES',
    envDelimiter: ',',
    multiple: true,
    type: 'string',
    validate: servingNameSchema,
  })
  .options(fleetOption)
  .options(databaseOption)
  .options(buildsOption)
  .options(updateBoundOptions)
  .action(serveHub);
