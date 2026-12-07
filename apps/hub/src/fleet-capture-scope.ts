import type { NodeIdentity } from '@handspike/api/identity.js';
import { captureScopeSchema } from '@handspike/api/report.js';
import type { CaptureScope } from '@handspike/api/report.js';
import { findHost, loadFleet } from '@handspike/engine/fleet/repo.js';
import { compose } from '@handspike/engine/layers/compose.js';
import { captureScope } from '@handspike/engine/layers/root.js';

// What the Hub names in its answer to a report (ADR-0043): the capture scope the Fleet
// configuration declares for the Node, read from the Hub's checkout of it.

/** The Node's capture scope, or why the Hub has none for it. */
export type NodeCaptureScope =
  | { readonly kind: 'scope'; readonly scope: CaptureScope }
  | { readonly kind: 'none'; readonly reason: string };

/**
 * Composes the configuration of the Node named `node`, the entry of that name under `fleet/hosts`
 * in the checkout at `checkout`, and gives its capture scope with the files in one fixed order, so
 * one configuration always gives one scope. Gives no scope, with the reason, when the checkout
 * does not declare the Node, when reading or composing fails, or when the scope passes the bounds
 * of `captureScopeSchema`. Never throws.
 */
export async function nodeCaptureScope(node: string, checkout: string): Promise<NodeCaptureScope> {
  try {
    const host = findHost(await loadFleet(checkout), node);
    const declared = captureScope(await compose(checkout, host));
    const parsed = captureScopeSchema.safeParse({
      files: [...(declared.files ?? [])].toSorted(),
      workspaceRoot: declared.workspaceRoot,
    });
    return parsed.success
      ? { kind: 'scope', scope: parsed.data }
      : {
          kind: 'none',
          reason: `its capture scope passes the bounds of an answer: ${parsed.error.issues.map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`).join('; ')}`,
        };
  } catch (error) {
    return { kind: 'none', reason: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * The capture scope of each Node from the checkout at `checkout`, as the report route asks for it.
 * Gives `undefined` for a Node with none, and says why through `warn`, once for each reason a Node
 * has: a Node whose reason has not changed since the last one said is not said again, so a steady
 * state does not warn on every report. A Node that gets a scope again is said afresh the next time
 * it gets none.
 */
export function captureScopeSource({
  checkout,
  warn,
}: {
  readonly checkout: string;
  readonly warn: (message: string) => void;
}): (node: NodeIdentity) => Promise<CaptureScope | undefined> {
  const said = new Map<string, string>();
  return async (node) => {
    const found = await nodeCaptureScope(node, checkout);
    if (found.kind === 'scope') {
      said.delete(node);
      return found.scope;
    }
    if (said.get(node) !== found.reason) {
      said.set(node, found.reason);
      warn(
        `The Hub names no capture scope for Node ${node}, so it captures as it was last told: ${found.reason}`,
      );
    }
    return undefined;
  };
}
