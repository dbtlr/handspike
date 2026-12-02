import { z } from 'zod';

import { sha256 } from '../../capture/files.js';
import { readText } from '../../executor/executor.js';
import { errorLines } from '../../executor/output.js';
import { childPath } from '../../executor/path.js';
import type { Formula, Probed } from '../../formula/formula.js';
import { absolutePath } from './shared.js';

const hash = z.string().regex(/^[0-9a-f]{64}$/);

const pairingInputs = z.strictObject({
  /** The Agent binary of the account, which runs `pair`. */
  agent: absolutePath,
  /** The Agent's state folder, which holds `credentials.json`. */
  state: absolutePath,
  /** The Node's identity the Agent is paired as. */
  node: z.string().min(1),
  /** The Hub's origin, the only place the Agent sends its credential. */
  hubOrigin: z.string().min(1),
  /** The SHA-256 of the credential the Hub issued the Agent. */
  agentCredentialSha256: hash,
  /** The SHA-256 of the Hub's credential, which the Agent checks every call against. */
  hubCredentialSha256: hash,
  /** The pairing bundle, as JSON: a secret, which only pairing reads and nothing shows. */
  bundle: z.string().optional(),
});

export type PairingInputs = z.infer<typeof pairingInputs>;

/** What the Agent's credential store holds: no pairing, or one, with its credential as a hash. */
export type PairingFound =
  | { paired: false }
  | {
      paired: true;
      node: string;
      hubOrigin: string;
      agentCredentialSha256: string;
      hubCredentialSha256: string;
    };

/** The store's pairing keys, as the Agent's `pair` writes them (`apps/agent/src/state/credentials.ts`). */
const pairingKeys = ['node', 'hub_origin', 'agent_credential', 'hub_credential_sha256'] as const;

/**
 * What the store's text says of pairing. A store that is not a JSON object, or that holds some of
 * the pairing keys and not others, or one that is not a string, is a shape it does not know; its
 * findings name only the keys, never a value.
 */
function readStore(path: string, text: string): Probed<PairingFound> {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return {
      known: false,
      reason: `${path} is not JSON`,
      findings: { path },
    };
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return { known: false, reason: `${path} is not a JSON object`, findings: { path } };
  }
  const store = new Map(Object.entries(value));
  const held = pairingKeys.filter((key) => store.has(key));
  if (held.length === 0) {
    return { known: true, found: { paired: false } };
  }
  const [node, hubOrigin, agentCredential, hubCredentialSha256] = pairingKeys.map((key) =>
    store.get(key),
  );
  if (
    typeof node !== 'string' ||
    typeof hubOrigin !== 'string' ||
    typeof agentCredential !== 'string' ||
    typeof hubCredentialSha256 !== 'string'
  ) {
    return {
      known: false,
      reason: `${path} holds a pairing handspike cannot read`,
      findings: { path, keys: [...store.keys()] },
    };
  }
  return {
    known: true,
    found: {
      paired: true,
      node,
      hubOrigin,
      agentCredentialSha256: sha256(agentCredential),
      hubCredentialSha256,
    },
  };
}

/**
 * The Agent is paired with the credentials the Hub issued in this adoption (ADR-0010, ADR-0042):
 * its credential store, `credentials.json` in its state folder, names the Node and the Hub's origin,
 * and holds the Agent's credential and the Hub's credential's hash that the inputs name by hash.
 * Carried out as the account the Agent manages.
 *
 * Neither a credential nor the bundle ever leaves the probe or the run: what it found holds the
 * Agent's credential only as its SHA-256, and `redact` drops the bundle, which `runOperations`
 * then removes from every detail. Apply runs the Agent's `pair` with the bundle on its standard
 * input. Without a bundle it cannot pair, and fails: a store that does not match holds credentials
 * the Hub did not issue in this adoption.
 */
export const agentPairing: Formula<PairingInputs, PairingFound> = {
  name: 'agent.pairing',
  version: 1,
  privilege: 'user',
  inputs: pairingInputs,
  subject: (inputs) => inputs.state,
  describe: (inputs) => `pair the Agent at ${inputs.state} as ${inputs.node}`,
  redact: ({ bundle: _bundle, ...inputs }) => inputs,
  async probe(ctx, inputs) {
    const path = childPath(inputs.state, 'credentials.json');
    const info = await ctx.executor.stat(path);
    if (info === null) {
      return { known: true, found: { paired: false } };
    }
    if (info.type !== 'file') {
      return {
        known: false,
        reason: `a ${info.type} is at ${path}, not the Agent's credential store`,
        findings: { path, type: info.type },
      };
    }
    return readStore(path, (await readText(ctx.executor, path)) ?? '');
  },
  check: (inputs, found) =>
    found.paired &&
    found.node === inputs.node &&
    found.hubOrigin === inputs.hubOrigin &&
    found.agentCredentialSha256 === inputs.agentCredentialSha256 &&
    found.hubCredentialSha256 === inputs.hubCredentialSha256,
  async apply(ctx, inputs, found) {
    if (inputs.bundle === undefined) {
      return {
        ok: false,
        detail: found.paired
          ? `the Agent holds credentials the Hub did not issue for this adoption; pair it again with a new bundle`
          : `the Agent at ${inputs.state} is not paired, and the operation carries no bundle to pair it with`,
      };
    }
    const paired = await ctx.executor.run(inputs.agent, ['pair', '--state', inputs.state], {
      input: inputs.bundle,
    });
    if (paired === undefined) {
      return { ok: false, detail: `${inputs.agent} could not run` };
    }
    if (paired.code !== 0) {
      return { ok: false, detail: `${inputs.agent} pair failed: ${errorLines(paired)}` };
    }
    return { ok: true, detail: `paired the Agent as ${inputs.node}` };
  },
};
