import type { Unanswered } from '@handspike/api/connection.js';
import type { InstanceIdentity, NodeIdentity } from '@handspike/api/identity.js';
import { updateAnswerSchema, updateAnswerStatuses } from '@handspike/api/update.js';
import type { BinaryName, UpdateManifest } from '@handspike/api/update.js';
import { versionUnsupportedSchema } from '@handspike/api/version.js';
import type { AgentCalls } from '@handspike/service/hub-connections.js';

// The Hub's side of the update call (ADR-0041, ADR-0054): a call on the Node's Agent connection
// whose body is the manifest alone. The Agent downloads each binary it stages from the Hub's build
// download, so the call carries none.

/** How an update call ended. */
export type UpdateCallOutcome =
  | {
      readonly kind: 'accepted';
      readonly instance: InstanceIdentity;
      readonly staged: readonly BinaryName[];
    }
  | { readonly kind: 'current'; readonly instance: InstanceIdentity }
  | {
      readonly kind: 'refused';
      readonly reason: string;
      readonly detail: string;
      readonly instance: InstanceIdentity;
    }
  /** The Agent refused the Hub's version, with 426 (ADR-0040). */
  | { readonly kind: 'version-refused'; readonly detail: string }
  | Unanswered;

/**
 * Makes the update call once to `node` over its Agent connection, with `manifest` as its body,
 * waiting `timeoutMs` for the answer, and reads it (ADR-0041): only a 200, 202, or 422 carries one,
 * and the outcome is read from its body; an `accepted` or `current` answer for another attempt or
 * version is no answer. A 426 is a refusal outside that shape, which fails step 1 at once. Anything
 * else is no answer, and a call the connection could not carry never reached the Agent. Never
 * throws.
 */
export async function callUpdate(
  calls: Pick<AgentCalls, 'call'>,
  node: NodeIdentity,
  manifest: UpdateManifest,
  timeoutMs: number,
): Promise<UpdateCallOutcome> {
  const got = await calls.call(node, 'update', manifest, { timeoutMs });
  if (got.kind !== 'answer') {
    return got;
  }
  const { body, status } = got;
  if (status === 426) {
    const refusal = versionUnsupportedSchema.safeParse(body);
    return {
      detail: refusal.success ? refusal.data.remedy : 'the Agent refused the Hub’s version',
      kind: 'version-refused',
    };
  }
  const unreadable: Unanswered = {
    kind: 'no-answer',
    reason: `the Agent's answer, status ${String(status)}, is not one the update call gives`,
    status,
  };
  if (!(updateAnswerStatuses as readonly number[]).includes(status)) {
    return unreadable;
  }
  const answer = updateAnswerSchema.safeParse(body);
  if (!answer.success) {
    return unreadable;
  }
  const read = answer.data;
  if (read.outcome === 'refused') {
    return { detail: read.detail, instance: read.instance, kind: 'refused', reason: read.reason };
  }
  if (read.attempt !== manifest.attempt || read.version !== manifest.version) {
    return unreadable;
  }
  return read.outcome === 'accepted'
    ? { instance: read.instance, kind: 'accepted', staged: read.staged }
    : { instance: read.instance, kind: 'current' };
}
