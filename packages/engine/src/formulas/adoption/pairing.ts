import { z } from 'zod';

import { sha256 } from '../../capture/files.js';
import { readText } from '../../executor/executor.js';
import type { Executor } from '../../executor/executor.js';
import { errorLines } from '../../executor/output.js';
import { childPath } from '../../executor/path.js';
import type { Formula } from '../../formula/formula.js';
import { absolutePath } from './shared.js';

const hash = z.string().regex(/^[0-9a-f]{64}$/);

const pairingInputs = z.strictObject({
  /** The Agent binary of the account, which runs `pair`. */
  agent: absolutePath,
  /** The Agent's state folder, which holds `credentials.json`. */
  state: absolutePath,
  /** The Node's identity the Agent is paired as. */
  node: z.string().min(1),
  /** The Hub's HTTPS origin, the only place the Agent sends its credential. */
  hubOrigin: z.string().min(1),
  /** The SHA-256 of the Agent's credential, as the Hub holds it for the Node. */
  agentCredentialSha256: hash,
  /** The SHA-256 of the Hub's credential, which the Agent checks every call against. */
  hubCredentialSha256: hash,
});

export type PairingInputs = z.infer<typeof pairingInputs>;

/**
 * What the Agent's credential store says of its pairing: none (no store, or one without the pairing
 * keys), a pairing request the Agent has not finished (its `pairing-request.json` is still in the
 * state folder, whatever the store holds), a pairing with the Agent's credential as its SHA-256, or
 * a shape handspike cannot read, whose findings name only keys, never a value.
 */
export type AgentStore =
  | { readonly kind: 'missing' }
  | { readonly kind: 'unfinished' }
  | { readonly kind: 'unknown'; readonly reason: string; readonly findings: unknown }
  | {
      readonly kind: 'paired';
      readonly node: string;
      readonly hubOrigin: string;
      readonly agentCredentialSha256: string;
      readonly hubCredentialSha256: string;
    };

/** A fresh answer bound to both halves of one pairing. Neither hash travels over SSH. */
export function pairingProof(
  challenge: string,
  node: string,
  hashes: { readonly agentCredentialSha256: string; readonly hubCredentialSha256: string },
): string {
  return sha256(
    JSON.stringify([challenge, node, hashes.agentCredentialSha256, hashes.hubCredentialSha256]),
  );
}

/** What the formula found: the store's pairing, or none. */
export type PairingFound = Exclude<AgentStore, { kind: 'unknown' }>;

/** The store's pairing keys, as the Agent's `pair` writes them (`apps/agent/src/state/credentials.ts`). */
const pairingKeys = ['node', 'hub_origin', 'agent_credential', 'hub_credential_sha256'] as const;

/**
 * What the store's text says of pairing. A store that is not a JSON object, or that holds some of
 * the pairing keys and not others, or one that is not a string, is a shape it does not know.
 */
function readStore(path: string, text: string): AgentStore {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { kind: 'unknown', reason: `${path} is not JSON`, findings: { path } };
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return { kind: 'unknown', reason: `${path} is not a JSON object`, findings: { path } };
  }
  const store = new Map(Object.entries(value));
  const held = pairingKeys.filter((key) => store.has(key));
  if (held.length === 0) {
    return { kind: 'missing' };
  }
  const [node, hubOrigin, agentCredential, hubCredentialSha256] = pairingKeys.map((key) =>
    store.get(key),
  );
  if (
    typeof node !== 'string' ||
    typeof hubOrigin !== 'string' ||
    typeof agentCredential !== 'string' ||
    agentCredential === '' ||
    typeof hubCredentialSha256 !== 'string' ||
    !/^[0-9a-f]{64}$/u.test(hubCredentialSha256)
  ) {
    return {
      kind: 'unknown',
      reason: `${path} holds a pairing handspike cannot read`,
      findings: { path, keys: [...store.keys()] },
    };
  }
  return {
    kind: 'paired',
    node,
    hubOrigin,
    agentCredentialSha256: sha256(agentCredential),
    hubCredentialSha256,
  };
}

/**
 * Reads the Agent's credential store, `credentials.json` in its `state` folder, through an
 * executor of the account the Agent manages. The one reader of it outside the Agent: the formula's
 * probe and the Hub's plan for a pairing both use it. The Agent removes `pairing-request.json` last
 * when `pair` finishes (ADR-0053), so while that file is there the pairing is `unfinished`, and
 * running `pair` again finishes it.
 */
export async function readAgentStore(executor: Executor, state: string): Promise<AgentStore> {
  if ((await executor.stat(childPath(state, 'pairing-request.json'))) !== null) {
    return { kind: 'unfinished' };
  }
  const path = childPath(state, 'credentials.json');
  const info = await executor.stat(path);
  if (info === null) {
    return { kind: 'missing' };
  }
  if (info.type !== 'file') {
    return {
      kind: 'unknown',
      reason: `a ${info.type} is at ${path}, not the Agent's credential store`,
      findings: { path, type: info.type },
    };
  }
  return readStore(path, (await readText(executor, path)) ?? '');
}

/** What the Agent's `pair --no-wait` answered (ADR-0053). */
export type PairAnswer =
  | { readonly kind: 'paired' }
  /** Its pairing request is pending: `code` is its pairing code, a secret until it is approved. */
  | { readonly kind: 'pending'; readonly code: string }
  /** It failed, or answered what this reader cannot read. `detail` never holds its result. */
  | { readonly kind: 'failed'; readonly detail: string };

const pairResultSchema = z.union([
  z.object({ state: z.literal('paired') }),
  z.object({ state: z.literal('pending'), code: z.string().min(1) }),
]);

/**
 * Runs the Agent's `pair --hub <origin> --node <node> --no-wait` through `executor`, as the
 * account the Agent manages, and reads its JSON result. The one way the Hub runs `pair`, both to
 * send a pairing request and to finish one it approved. With `--no-wait` it never waits for an
 * approval: a pending pairing request answers at once with its code. A failure's detail is built
 * from standard error alone, since standard output carries the code.
 */
export async function askToPair(
  executor: Executor,
  inputs: Pick<PairingInputs, 'agent' | 'state' | 'node' | 'hubOrigin'>,
): Promise<PairAnswer> {
  const ran = await executor.run(inputs.agent, [
    'pair',
    '--hub',
    inputs.hubOrigin,
    '--node',
    inputs.node,
    '--state',
    inputs.state,
    '--no-wait',
  ]);
  if (ran === undefined) {
    return { kind: 'failed', detail: `${inputs.agent} could not run` };
  }
  if (ran.code !== 0) {
    return {
      kind: 'failed',
      detail: `${inputs.agent} pair failed: ${errorLines({ ...ran, stdout: '' })}`,
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(ran.stdout);
  } catch {
    parsed = undefined;
  }
  const result = pairResultSchema.safeParse(parsed);
  if (!result.success) {
    return { kind: 'failed', detail: `${inputs.agent} pair gave a result handspike cannot read` };
  }
  return result.data.state === 'paired'
    ? { kind: 'paired' }
    : { kind: 'pending', code: result.data.code };
}

/**
 * The Agent is paired with the Hub (ADR-0053): its credential store, `credentials.json` in its
 * state folder, names the Node and the Hub's origin, and holds the Agent's credential and the Hub's
 * credential's hash that the inputs name by hash, which are what the Hub holds for the Node.
 * Carried out as the account the Agent manages.
 *
 * The Hub approves the Agent's pairing request before this operation runs, so apply only finishes
 * it: it runs the Agent's `pair` with `--no-wait`, which reads the approval, checks its proof, and
 * writes the store. A pairing request still pending fails the operation, never naming its code. No
 * credential ever leaves the probe or the run: what it found holds the Agent's credential only as
 * its SHA-256.
 */
export const agentPairing: Formula<PairingInputs, PairingFound> = {
  name: 'agent.pairing',
  version: 3,
  privilege: 'user',
  inputs: pairingInputs,
  subject: (inputs) => inputs.node,
  describe: (inputs) => `pair the Agent at ${inputs.state} as ${inputs.node}`,
  async probe(ctx, inputs) {
    const store = await readAgentStore(ctx.executor, inputs.state);
    return store.kind === 'unknown'
      ? { known: false, reason: store.reason, findings: store.findings }
      : { known: true, found: store };
  },
  check: (inputs, found) =>
    found.kind === 'paired' &&
    found.node === inputs.node &&
    found.hubOrigin === inputs.hubOrigin &&
    found.agentCredentialSha256 === inputs.agentCredentialSha256 &&
    found.hubCredentialSha256 === inputs.hubCredentialSha256,
  async apply(ctx, inputs) {
    const answer = await askToPair(ctx.executor, inputs);
    switch (answer.kind) {
      case 'failed': {
        return { ok: false, detail: answer.detail };
      }
      case 'pending': {
        return {
          ok: false,
          detail: `the Agent's pairing request for ${inputs.node} is not approved, so pair could not finish it`,
        };
      }
      default: {
        return { ok: true, detail: `paired the Agent as ${inputs.node}` };
      }
    }
  },
};
