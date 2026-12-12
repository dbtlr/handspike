import { optionSet } from '@loomcli/core';

/**
 * `--fleet`, the Hub's checkout of the Fleet configuration: a folder holding `fleet/hosts`. `serve`
 * names each Node its capture scope and check-in interval from it, and finishes the apply of a Node that is behind at its
 * next report; without it, `serve` does neither. `node list`, `node plan`, and `node apply` need it.
 */
export const fleetOption = optionSet({
  fleet: {
    description:
      'The checkout of the Fleet configuration, a folder holding fleet/hosts. The Hub names each Node its capture scope and check-in interval from it, and plans a Node’s changes from it. serve runs without it, but then names neither and never finishes an apply at a later report; node list, node plan, and node apply need it.',
    env: 'HANDSPIKE_HUB_FLEET',
    type: 'string',
  },
});
