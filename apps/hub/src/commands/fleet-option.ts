import { optionSet } from '@loomcli/core';

/**
 * `--fleet`, the Hub's checkout of the Fleet configuration: a folder holding `fleet/hosts`. `serve`
 * names each Node its capture scope from it, and names none without it; `node plan` and
 * `node apply` plan from it and need it.
 */
export const fleetOption = optionSet({
  fleet: {
    description:
      'The checkout of the Fleet configuration, a folder holding fleet/hosts. The Hub names each Node its capture scope from it, and plans a Node’s changes from it. serve runs without it and names no capture scope; node plan and node apply need it.',
    env: 'HANDSPIKE_HUB_FLEET',
    type: 'string',
  },
});
