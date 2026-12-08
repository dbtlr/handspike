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
 * one configuration always gives one scope. It reads and checks the whole Fleet configuration
 * first, so a file it cannot read, another Node's included, gives no Node a scope (ADR-0043).
 * Gives no scope, with the reason, when the checkout does not declare the Node, when reading or
 * composing fails, or when the scope passes the bounds of `captureScopeSchema`. Never throws.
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

/** How long the Hub gives the lookup of one Node's scope before it names none, in milliseconds. */
export const captureScopeBoundMs = 5000;

/**
 * The capture scope of each Node from the checkout at `checkout`, as the report route asks for it.
 * Gives `undefined` for a Node with none, and says why through `warn`, once for each reason a Node
 * has: a Node whose reason has not changed since the last one said is not said again, so a steady
 * state does not warn on every report. A Node that gets a scope again is said afresh the next time
 * it gets none. A lookup that takes longer than `boundMs`, as when a file in the checkout never
 * finishes reading, is given up as none, with a reason that names the bound.
 */
export function captureScopeSource({
  boundMs = captureScopeBoundMs,
  checkout,
  lookup = nodeCaptureScope,
  warn,
}: {
  readonly boundMs?: number;
  readonly checkout: string;
  readonly lookup?: (node: string, checkout: string) => Promise<NodeCaptureScope>;
  readonly warn: (message: string) => void;
}): (node: NodeIdentity) => Promise<CaptureScope | undefined> {
  const said = new Map<string, string>();
  return async (node) => {
    const found = await withinBound(lookup(node, checkout), boundMs);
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

// `lookup`'s answer, or none naming the bound when it has not come within `boundMs`. The bound ends
// the wait, not the read: a read that never ends, such as of a named pipe, stays open, and enough
// of them hold every read of the Hub's until it restarts.
async function withinBound(
  lookup: Promise<NodeCaptureScope>,
  boundMs: number,
): Promise<NodeCaptureScope> {
  const late = Promise.withResolvers<NodeCaptureScope>();
  const timer = setTimeout(() => {
    late.resolve({
      kind: 'none',
      reason: `reading the Fleet configuration took longer than ${boundMs} ms`,
    });
  }, boundMs);
  try {
    return await Promise.race([lookup, late.promise]);
  } finally {
    clearTimeout(timer);
  }
}
