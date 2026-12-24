import { optionSet } from '@loomcli/core';

/**
 * `--fleet`, the Hub's checkout of the Fleet configuration: a folder holding `fleet/hosts`. `serve`
 * names each Node its capture scope and check-in interval from it, and finishes the apply of a Node that is behind at its
 * next report, and plans `node apply` from it; without it, `serve` does none of these. `node list`,
 * `node plan` and `fleet check` need it.
 */
export const fleetOption = optionSet({
  fleet: {
    description:
      'The checkout of the Fleet configuration, a folder holding fleet/hosts. The Hub names each Node its capture scope and check-in interval from it, and plans a Node’s changes from it. serve runs without it, but then names neither, never finishes an apply at a later report, plans no node apply, and runs no procedure; node list, node plan, procedure plan and fleet check need it.',
    env: 'HANDSPIKE_HUB_FLEET',
    type: 'string',
  },
});
