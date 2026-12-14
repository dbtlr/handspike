import {
  agentFrameLimit,
  frameKind,
  parseCall,
  parseHello,
  parseProbe,
  unauthenticatedCloseCode,
  unauthenticatedCloseReason,
  writeAnswer,
  writeReply,
} from '@handspike/api/connection.js';
import {
  authorizationHeader,
  authorizationHeaderName,
  credentialHash,
  sameHash,
} from '@handspike/api/credential.js';
import type { CredentialHash } from '@handspike/api/credential.js';
import { connectionPath } from '@handspike/api/paths.js';
import { formatParty, versionHeader } from '@handspike/api/version.js';

import type { verifiedHub } from './verified-hub.js';

// The Agent's side of the Agent connection (ADR-0051, ADR-0054). The Agent dials the Hub it paired
// with and keeps one connection open. It answers nothing on a connection until the Hub presents
// its credential in a `hello`; then it answers each probe and serves each call, answering it on
// the same connection while that connection is still its own.

/** What the Agent does with the connection's frames. */
export type AgentHandlers = {
  /** The hash of the Hub credential the pairing keeps, to check the hello against. */
  readonly hubCredentialHash: CredentialHash;
  /**
   * Serves one call the connection read. `hub` is the hello's party text, as sent. `signal` aborts
   * when the connection the call came on closes or is replaced. Never rejects.
   */
  readonly serve: (call: {
    readonly name: string;
    readonly body: unknown;
    readonly hub: string;
    readonly signal: AbortSignal;
  }) => Promise<{ readonly status: number; readonly body?: unknown }>;
  /** Called once per connection, after the Agent answers the first probe that follows the hello. */
  readonly onOpenForCalls?: () => void;
};

/** Dial the verified Hub without opening a listener or scheduling a capture. */
export function openAgentSocket(
  peer: ReturnType<typeof verifiedHub>,
  credential: string,
  version: string,
) {
  const url = new URL(connectionPath, peer.origin);
  url.protocol = 'wss:';
  const headers = {
    [authorizationHeaderName]: authorizationHeader(credential),
    [versionHeader]: formatParty({ program: 'agent', version }),
  };
  return new WebSocket(url, { headers, tls: peer.tls });
}

// The kinds of frame this Agent knows. Before the `hello`, a frame of one of these kinds that is
// not a readable `hello` refuses the Hub; a frame of another kind is ignored.
const knownKinds = new Set(['hello', 'probe', 'reply', 'call', 'answer']);

// The hello's party text when the hello names a Hub and carries the credential whose hash the
// pairing keeps, compared in constant time. The credential itself is kept nowhere.
function acceptedHub(frame: string, kept: CredentialHash): string | undefined {
  const hello = parseHello(frame);
  return hello !== undefined &&
    hello.party.program === 'hub' &&
    sameHash(credentialHash(hello.credential), kept)
    ? hello.text
    : undefined;
}

/**
 * Maintain the single outbound link, including during quiet periods between captures. A
 * connection attempt is bounded to ten seconds, a silent connection is abandoned after 45, and a
 * failed or refused attempt is retried after one second, doubling to 30, until a healthy exchange.
 */
export function connectAgent(
  peer: ReturnType<typeof verifiedHub>,
  credential: string,
  version: string,
  handlers: AgentHandlers,
) {
  let active: WebSocket | undefined;
  // Ends the active connection's calls, when the Agent stops.
  let endActive: (() => void) | undefined;
  let timer: ReturnType<typeof setTimeout>;
  let delay = 1000;

  function dial() {
    const socket = openAgentSocket(peer, credential, version);
    active = socket;
    // Aborts the calls this connection serves once it is no longer the Agent's.
    const ended = new AbortController();
    endActive = () => ended.abort();
    // The hello's party text, once the Agent accepted it.
    let hub: string | undefined;
    let openForCalls = false;
    function disconnected() {
      if (active !== socket) {
        return;
      }
      active = undefined;
      ended.abort();
      clearTimeout(timer);
      timer = setTimeout(dial, delay);
      delay = Math.min(30000, delay * 2);
    }
    function expire() {
      disconnected();
      socket.terminate();
    }
    function watch() {
      if (active !== socket) {
        return;
      }
      clearTimeout(timer);
      timer = setTimeout(expire, 45000);
    }
    function healthy() {
      if (active !== socket) {
        return;
      }
      delay = 1000;
      watch();
    }
    // Refuses the Hub at the hello: the attempt counts as failed, so the delay is not reset.
    function refuse() {
      disconnected();
      socket.close(unauthenticatedCloseCode, unauthenticatedCloseReason);
    }
    async function serveCall(frame: string) {
      const call = parseCall(frame);
      if (call === undefined || hub === undefined) {
        return;
      }
      let answer;
      try {
        answer = await handlers.serve({
          body: call.body,
          hub,
          name: call.name ?? '',
          signal: ended.signal,
        });
      } catch {
        return;
      }
      if (active === socket) {
        socket.send(writeAnswer({ ...answer, id: call.id }));
      }
    }
    function read(frame: string) {
      const kind = frameKind(frame);
      if (!knownKinds.has(kind)) {
        return;
      }
      if (hub === undefined) {
        hub = kind === 'hello' ? acceptedHub(frame, handlers.hubCredentialHash) : undefined;
        if (hub === undefined) {
          refuse();
        } else {
          healthy();
        }
        return;
      }
      if (kind === 'hello') {
        refuse();
      } else if (kind === 'probe') {
        const id = parseProbe(frame);
        if (id === undefined) {
          return;
        }
        healthy();
        socket.send(writeReply(id));
        if (!openForCalls) {
          openForCalls = true;
          handlers.onOpenForCalls?.();
        }
      } else if (kind === 'call') {
        void serveCall(frame);
      }
    }
    timer = setTimeout(expire, 10000);
    socket.addEventListener('open', watch);
    socket.addEventListener('close', disconnected);
    socket.addEventListener('ping', healthy);
    socket.addEventListener('message', ({ data }) => {
      if (active !== socket) {
        return;
      }
      watch();
      if (typeof data !== 'string' || data.length > agentFrameLimit) {
        return;
      }
      if (Buffer.byteLength(data) <= agentFrameLimit) {
        read(data);
      }
    });
  }
  dial();
  function stop() {
    clearTimeout(timer);
    const socket = active;
    active = undefined;
    endActive?.();
    socket?.terminate();
  }
  return { stop };
}
