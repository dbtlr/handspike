import type { Unanswered } from '@handspike/api/connection.js';
import type { InstanceIdentity, NodeIdentity } from '@handspike/api/identity.js';
import { statusPath, updatePath } from '@handspike/api/paths.js';
import { agentStatusSchema } from '@handspike/api/status.js';
import {
  binaryNames,
  updateAnswerSchema,
  updateAnswerStatuses,
  updateMethod,
  updateParts,
} from '@handspike/api/update.js';
import type { BinaryName, UpdateManifest } from '@handspike/api/update.js';
import { versionUnsupportedSchema } from '@handspike/api/version.js';

import { callAgent } from '../runs/agent-client.js';
import type { AgentCallTarget } from '../runs/agent-client.js';

// The Hub's side of the Agent's update call (ADR-0041) and of the status call that confirms the
// Agent accepts the Hub's credential (ADR-0053). The update call's body is streamed: the manifest
// part, then each binary the manifest lists, read from the builds folder as the call is sent, so
// the Hub never holds a binary whole.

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
  /** The Agent refused the Hub's `Handspike-Version` header, with HTTP 426 (ADR-0040). */
  | { readonly kind: 'version-refused'; readonly detail: string }
  /** The Agent refused the Hub's credential, with HTTP 401 (ADR-0053). */
  | { readonly kind: 'credential-refused' }
  | Unanswered;

const encoder = new TextEncoder();

/** A boundary no binary's bytes are read for: random, so a body cannot hold it by design. */
const newBoundary = (): string => `handspike-${crypto.randomUUID()}`;

// The body as parts: the manifest, then each listed binary from its file, in the order of
// `binaryNames`. A file that ends short of its declared size leaves the body short, which the Agent
// refuses; one that grew is cut at its declared size, which its hash then refuses.
async function* multipartBody(
  boundary: string,
  manifest: UpdateManifest,
  files: Readonly<Partial<Record<BinaryName, string>>>,
): AsyncGenerator<Uint8Array> {
  yield encoder.encode(
    `--${boundary}\r\nContent-Disposition: form-data; name="${updateParts.manifest}"\r\n\r\n${JSON.stringify(manifest)}\r\n`,
  );
  for (const name of binaryNames) {
    const binary = manifest.binaries[name];
    const path = files[name];
    if (binary === undefined || path === undefined) {
      continue;
    }
    yield encoder.encode(
      `--${boundary}\r\nContent-Disposition: form-data; name="${updateParts[name]}"; filename="${name === 'agent' ? 'handspike-agent' : 'handspike'}"\r\nContent-Type: application/octet-stream\r\n\r\n`,
    );
    let left = binary.size;
    // oxlint-disable-next-line eslint/no-await-in-loop -- a file is streamed chunk by chunk.
    for await (const chunk of Bun.file(path).stream()) {
      if (left === 0) {
        break;
      }
      const piece = chunk.byteLength > left ? chunk.subarray(0, left) : chunk;
      left -= piece.byteLength;
      yield piece;
    }
    yield encoder.encode('\r\n');
  }
  yield encoder.encode(`--${boundary}--\r\n`);
}

function streamOf(parts: AsyncGenerator<Uint8Array>): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    cancel: async () => {
      await parts.return(undefined);
    },
    pull: async (controller) => {
      const next = await parts.next();
      if (next.done === true) {
        controller.close();
      } else {
        controller.enqueue(next.value);
      }
    },
  });
}

/**
 * Makes the update call once (ADR-0041), carrying `manifest` and each binary it lists from the file
 * `files` names, and reads the answer: only a 200, 202, or 422 carries one, and the outcome is read
 * from its body; an `accepted` or `current` answer for another attempt or version is no answer. A
 * 426 or 401 is a refusal outside that shape, which fails step 1 at once. Anything else is no
 * answer. Never throws.
 */
export async function callUpdate(
  target: AgentCallTarget,
  manifest: UpdateManifest,
  files: Readonly<Partial<Record<BinaryName, string>>>,
): Promise<UpdateCallOutcome> {
  const boundary = newBoundary();
  const got = await callAgent(target, updatePath, {
    body: streamOf(multipartBody(boundary, manifest, files)),
    contentType: `multipart/form-data; boundary=${boundary}`,
    method: updateMethod,
  });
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
  if (status === 401) {
    return { kind: 'credential-refused' };
  }
  const unreadable: Unanswered = {
    kind: 'no-answer',
    reason: `the Agent's answer, HTTP ${String(status)}, is not one the update call gives`,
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

/** How the status call ended. */
export type StatusOutcome =
  /** A 200 naming the Node: the Agent accepts the Hub's credential (ADR-0053). */
  | { readonly kind: 'confirmed'; readonly instance: InstanceIdentity; readonly version: string }
  /** Any other answer, such as a 401 for the credential or a 426 for the version. */
  | { readonly kind: 'refused'; readonly reason: string }
  | Unanswered;

/**
 * Calls the Agent's status call once, and says whether a 200 confirms the Agent, paired as `node`,
 * accepts the Hub's credential. Never throws.
 */
export async function callStatus(
  target: AgentCallTarget,
  node: NodeIdentity,
): Promise<StatusOutcome> {
  const got = await callAgent(target, statusPath, { method: 'GET' });
  if (got.kind !== 'answer') {
    return got;
  }
  if (got.status !== 200) {
    return { kind: 'refused', reason: `the status call answered HTTP ${String(got.status)}` };
  }
  const status = agentStatusSchema.safeParse(got.body);
  if (!status.success) {
    return { kind: 'refused', reason: 'the status call answered with no status' };
  }
  return status.data.node === node
    ? { instance: status.data.instance, kind: 'confirmed', version: status.data.version }
    : { kind: 'refused', reason: `the Agent is paired as ${status.data.node}, not ${node}` };
}
