import { Command } from '@loomcli/core';
import { json } from '@loomcli/plugins/format/views';

import { checkFleetFolder } from '../actions/fleet-check.js';
import type { FleetCheck } from '../fleet-check.js';
import { fleetOption } from './fleet-option.js';

export const fleetCheckCommand = new Command('check', {
  description:
    'Check a Fleet configuration folder for what the Hub would refuse, for every Node and procedure it declares, before any Node has paired. Names each refusal with its file where the check knows it, and gives the first of each Node and each procedure, so check again after a fix. Warns of declarations the Hub accepts that the Nodes named do not get as declared. It reads only the folder: it needs no database, serving Hub or network, and writes nothing. It cannot see what depends on a Node, such as installed packages, facts, sudo rights and existing files, so review node plan before an apply. Exits 0 when nothing is refused, warnings included, and with a failure status otherwise. The result is written to stdout as JSON.',
})
  .options(fleetOption)
  .result<FleetCheck>({ views: { json: json() } })
  .action(checkFleetFolder);

export const fleetCommand = new Command('fleet', {
  description: 'Check the Fleet configuration.',
}).command(fleetCheckCommand);
