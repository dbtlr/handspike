import type { CallName, Exchange } from '@handspike/api/connection.js';
import type { CredentialHash } from '@handspike/api/credential.js';
import type { NodeIdentity } from '@handspike/api/identity.js';
import type { AgentCalls } from '@handspike/service/hub-connections.js';

// Agent connections for the Hub's tests: a test scripts what each call comes back with, in place
// of an Agent on a real connection, and reads back what the Hub sent. The round-trip tests use real
// connections; this stands in only where a test needs an outcome no real Agent gives on demand.

/** One call the Hub under test sent, as it gave it to `call`. */
export type SentCall = {
  readonly node: NodeIdentity;
  readonly name: CallName;
  readonly body: unknown;
  readonly timeoutMs: number;
  readonly closeOnNoAnswer: boolean;
  /** The pairing the call was limited to, when it was. */
  readonly pairing?: CredentialHash;
};

export type ScriptedCalls = AgentCalls & {
  /** Every call sent, in order. */
  readonly sent: readonly SentCall[];
};

/**
 * Agent connections whose every call comes back with what `answer` gives. Each Node has a
 * connection open for calls that names `version`, unless `open`, `agentVersion` or `refusedHello`
 * says otherwise for it; a Node `open` gives no connection names no version unless `agentVersion`
 * says one. A call to a Node whose connection is not open for calls is not reached, and `answer`
 * is not asked. Waiting for a connection that is not open for calls waits through `wait`, which
 * a test gives to move its own clock, and then answers whether it is open; with no `wait` it
 * answers at once.
 */
export function scriptedCalls(script: {
  /** The Hub's own version, which each Node's connection names unless `agentVersion` says not. */
  readonly version: string;
  readonly answer: (call: SentCall) => Exchange | Promise<Exchange>;
  readonly open?: (node: NodeIdentity) => boolean;
  readonly agentVersion?: (node: NodeIdentity) => string | undefined;
  readonly refusedHello?: (node: NodeIdentity) => boolean;
  readonly wait?: (ms: number) => Promise<void>;
}): ScriptedCalls {
  const sent: SentCall[] = [];
  const open = (node: NodeIdentity): boolean => script.open?.(node) ?? true;
  return {
    agentVersion: (node) => {
      if (script.agentVersion !== undefined) {
        return script.agentVersion(node);
      }
      return open(node) ? script.version : undefined;
    },
    call: async (node, name, body, options) => {
      if (!open(node)) {
        return {
          kind: 'not-reached',
          reason: "The Node's Agent connection is not open for calls.",
        };
      }
      const call: SentCall = {
        body,
        closeOnNoAnswer: options.closeOnNoAnswer === true,
        name,
        node,
        ...(options.pairing !== undefined && { pairing: options.pairing }),
        timeoutMs: options.timeoutMs,
      };
      sent.push(call);
      return script.answer(call);
    },
    openForCalls: open,
    refusedHello: (node) => script.refusedHello?.(node) ?? false,
    sent,
    whenOpenForCalls: async (node, timeoutMs) => {
      if (!open(node)) {
        await script.wait?.(timeoutMs);
      }
      return open(node);
    },
  };
}
