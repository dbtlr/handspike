import { findHost, loadFleet } from '@handspike/engine/fleet/repo.js';
import { compose } from '@handspike/engine/layers/compose.js';
import type { Composed } from '@handspike/engine/layers/compose.js';

/**
 * Composes the configuration of the Node named `node`, the entry of that name under `fleet/hosts`
 * in the checkout at `checkout`: the one way the Hub reads the Fleet configuration for a Node, for
 * its capture scope and check-in interval and for its plan. It reads and checks the whole Fleet configuration first, so a
 * file it cannot read, another Node's included, fails it. Throws `HostNotFoundError` for a Node the
 * checkout does not declare, and the engine's own errors for a configuration that does not read.
 */
export async function composeNode(checkout: string, node: string): Promise<Composed> {
  const host = findHost(await loadFleet(checkout), node);
  return compose(checkout, host);
}
