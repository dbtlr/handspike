import { EX_DATAERR, FatalError } from '@loomcli/core';
import type { ActionHandler } from '@loomcli/core';

import type { fleetCheckCommand } from '../commands/fleet.js';
import { checkFleet, describeFleetCheck } from '../fleet-check.js';
import { requiredFleetCheckout } from './serve.js';

/** The Hub would refuse something the folder declares. */
export class FleetRefusedError extends FatalError {
  static override readonly code = 'fleet-refused';
  static override readonly exitCode = EX_DATAERR;

  constructor(count: number) {
    super(
      `The Hub would refuse this folder (${count === 1 ? '1 problem' : `${count} problems`}). Fix each file named, and check again: a Node or a procedure can have more than the first problem shown.`,
    );
    this.name = 'FleetRefusedError';
  }
}

export const checkFleetFolder: ActionHandler<typeof fleetCheckCommand> = async ({
  host,
  options,
  out,
}) => {
  const check = await checkFleet(await requiredFleetCheckout(host, options.fleet));
  await out.results(check);
  await out.info(describeFleetCheck(check).join('\n'));
  if (check.refusals.length > 0) {
    throw new FleetRefusedError(check.refusals.length);
  }
};
