import {
  frameKind,
  hubFrameLimit,
  parseAnswer,
  parseReply,
  unauthenticatedCloseCode,
  unauthenticatedCloseReason,
  writeCall,
  writeHello,
  writeProbe,
} from '@handspike/api/connection.js';
import type { CallName, Exchange } from '@handspike/api/connection.js';
import { credentialHash } from '@handspike/api/credential.js';
import type { CredentialHash } from '@handspike/api/credential.js';
import type { NodeIdentity } from '@handspike/api/identity.js';

// The Hub's side of the Agent connection. Each Node holds at most
// one open connection, and only the socket authenticated for a Node may answer its current probe
// or a call sent on it. At a connection's opening the Hub presents its credential for the Node in
// a `hello`, then probes; the connection is open for calls from the Agent's reply until it closes.
// The Hub checks each connection every 15 seconds with a ping, and checks again that it still
// accepts the connection's credential and holds the Hub credential its `hello` presented, then and
// before each probe and call, closing a connection that fails either: so revocation, replacement
// and a store reset close it by the next check.

/**
 * What a connection was opened with: the Node, the hash of the Agent credential it presented, so
 * the Hub can check that credential again, and the Agent's version as its upgrade's
 * `Handspike-Version` header named it.
 */
export type ConnectionData = {
  readonly node: NodeIdentity;
  readonly credentialHash: CredentialHash;
  readonly version: string;
};

/** Where the serving Hub records each connection's opening, its answered probe, and its closing. */
export type ConnectionRecord = {
  readonly opened: (connection: string, node: NodeIdentity) => void;
  /** The connection became open for calls: the Agent answered the probe after the `hello`. */
  readonly ready: (connection: string) => void;
  readonly closed: (connection: string) => void;
  /** The Agent closed the connection at the `hello`: it refused the Hub's credential. */
  readonly refused?: (connection: string) => void;
};

/** How long the Hub waits for one call's answer, and whether it gives up on the connection then. */
export type CallOptions = {
  /** Limit a network check or release to the connection that justified it. */
  readonly connection?: string;
  /** Limit a call to a connection opened with this Agent credential. */
  readonly pairing?: CredentialHash;
  readonly timeoutMs: number;
  /**
   * Close the connection when no answer comes in time, which ends every other call outstanding
   * on it, so a frame still queued never reaches the Agent after one the Hub sends later.
   */
  readonly closeOnNoAnswer?: boolean;
};

type Socket = Bun.ServerWebSocket<ConnectionData>;
type Link = {
  readonly socket: Socket;
  readonly connection: string;
  readonly heartbeat: ReturnType<typeof setInterval>;
  /** The last ping got no pong yet. */
  waiting: boolean;
  /** A frame arrived from the Agent since the last check. */
  heard: boolean;
  /** What the runtime still held to send at the last check. */
  buffered: number;
  /** The Hub sent its `hello` on this connection. Without one, the Agent answers nothing. */
  greeted: boolean;
  /** The hash of the Hub credential the `hello` presented, never the credential. */
  presented?: CredentialHash;
  /** Open for calls: the Agent answered the probe after the `hello`. */
  open: boolean;
  /** The opening probe, while it is outstanding. */
  opening?: Promise<void>;
  /** The one outstanding probe. */
  pending?: { readonly id: string; readonly finish: (failure?: string) => void };
  /** The calls waiting for an answer on this connection, by id. */
  readonly calls: Map<string, (exchange: Exchange) => void>;
};

/** How long the Hub waits for a probe's reply. */
const probeTimeoutMs = 5000;

/**
 * The Hub's Agent connections. `version` is the Hub's own version, named in each `hello` and
 * compared with each Agent's. `hubCredential` gives the Hub credential of a Node, read at each
 * connection's opening; `undefined` is the "to pair again" state, in which the Hub sends nothing
 * on the connection but its checks. Every check, probe and call first asks whether `hubCredential`
 * still gives the Hub credential the connection's `hello` presented and, with `accepts`, whether
 * the Hub still accepts the connection's Agent credential, and closes it when not. With
 * `record`, each connection is recorded as it opens, becomes open for calls, is refused and
 * closes. `checkEvery` is the interval of the check, 15 seconds unless a test shortens it.
 */
export function hubConnections({
  accepts,
  checkEvery = 15000,
  hubCredential,
  onOpenForCalls,
  record,
  version,
}: {
  readonly version: string;
  readonly hubCredential: (node: NodeIdentity) => string | undefined;
  readonly onOpenForCalls?: (node: NodeIdentity) => void;
  readonly accepts?: (data: ConnectionData) => boolean;
  readonly checkEvery?: number;
  readonly record?: ConnectionRecord;
}) {
  const links = new Map<NodeIdentity, Link>();
  // The Nodes whose Agent refused the Hub's credential, with the hash of the one it refused, until a
  // connection opens for calls again.
  const refused = new Map<NodeIdentity, CredentialHash>();
  // Who waits for each Node's connection to open for calls.
  const openWaiters = new Map<NodeIdentity, Set<() => void>>();

  function current(socket: Socket): Link | undefined {
    const link = links.get(socket.data.node);
    return link?.socket === socket ? link : undefined;
  }
  function drop(socket: Socket, code?: number) {
    const link = current(socket);
    if (link === undefined) {
      return;
    }
    clearInterval(link.heartbeat);
    links.delete(socket.data.node);
    link.pending?.finish('disconnected');
    for (const settle of link.calls.values()) {
      settle({ kind: 'no-answer', reason: 'The Agent connection closed before the answer came.' });
    }
    link.calls.clear();
    if (code === unauthenticatedCloseCode && !link.open && link.presented !== undefined) {
      refused.set(socket.data.node, link.presented);
      record?.refused?.(link.connection);
    }
    record?.closed(link.connection);
  }
  function terminate(socket: Socket) {
    drop(socket);
    socket.terminate();
  }
  // Closes the connection when the Hub no longer accepts its credential, or no longer holds the Hub
  // credential its `hello` presented. Answers whether it stays.
  function stillAccepted(socket: Socket): boolean {
    const presented = current(socket)?.presented;
    const held = presented === undefined ? undefined : credentialFor(socket.data.node);
    const stillHeld =
      presented === undefined || (held !== undefined && credentialHash(held) === presented);
    if (stillHeld && (accepts === undefined || accepts(socket.data))) {
      return true;
    }
    drop(socket);
    socket.close(unauthenticatedCloseCode, unauthenticatedCloseReason);
    return false;
  }
  // The Hub credential for a Node, or `undefined` when it holds none or cannot read it.
  function credentialFor(node: NodeIdentity): string | undefined {
    try {
      return hubCredential(node);
    } catch {
      return undefined;
    }
  }
  // A check: closes a connection the Hub no longer accepts, and one whose last ping got no answer
  // unless it shows it is alive another way: a frame came from the Agent, or the runtime sent part
  // of what it held, since the last check. A connection busy with a large frame queues its ping
  // behind that frame, so its pong comes late.
  function check(socket: Socket) {
    const link = current(socket);
    if (link === undefined || !stillAccepted(socket)) {
      return;
    }
    const buffered = socket.getBufferedAmount();
    if (link.waiting && !link.heard && buffered >= link.buffered) {
      terminate(socket);
      return;
    }
    link.waiting = true;
    link.heard = false;
    link.buffered = buffered;
    socket.ping();
  }
  function openedForCalls(node: NodeIdentity, link: Link) {
    link.open = true;
    refused.delete(node);
    record?.ready(link.connection);
    onOpenForCalls?.(node);
    const waiters = openWaiters.get(node);
    openWaiters.delete(node);
    for (const wake of waiters ?? []) {
      wake();
    }
  }
  const websocket: Bun.WebSocketHandler<ConnectionData> = {
    close: (socket, code) => drop(socket, code),
    idleTimeout: 0,
    maxPayloadLength: hubFrameLimit,
    message(socket, message) {
      const link = current(socket);
      if (link === undefined) {
        return;
      }
      link.heard = true;
      if (typeof message !== 'string') {
        return;
      }
      const kind = frameKind(message);
      if (kind === 'reply') {
        const id = parseReply(message);
        if (id !== undefined && link.pending?.id === id) {
          link.pending.finish();
        }
      } else if (kind === 'answer') {
        const answer = parseAnswer(message);
        if (answer !== undefined) {
          link.calls.get(answer.id)?.({ body: answer.body, kind: 'answer', status: answer.status });
        }
      }
    },
    open(socket) {
      const { node } = socket.data;
      // A pairing can end between the check of the upgrade and now. The credential is read first, so
      // that of the next pairing is never presented to a connection of the one before, and a connection
      // that is refused here ends no other.
      const credential = credentialFor(node);
      if (accepts !== undefined && !accepts(socket.data)) {
        socket.close(unauthenticatedCloseCode, unauthenticatedCloseReason);
        return;
      }
      const old = links.get(node);
      if (old) {
        terminate(old.socket);
      }
      const connection = crypto.randomUUID();
      const link: Link = {
        buffered: 0,
        calls: new Map(),
        connection,
        greeted: false,
        heard: false,
        heartbeat: setInterval(() => check(socket), checkEvery),
        open: false,
        socket,
        waiting: false,
      };
      links.set(node, link);
      record?.opened(connection, node);
      if (credential === undefined) {
        return;
      }
      socket.send(writeHello({ program: 'hub', version }, credential));
      link.greeted = true;
      link.presented = credentialHash(credential);
      link.opening = probeAtOpening(socket, link);
    },
    pong(socket) {
      const link = current(socket);
      if (link !== undefined) {
        link.waiting = false;
        link.heard = true;
      }
    },
    sendPings: false,
  };
  // Probes a connection after its `hello`, and opens it for calls once the Agent answers while it
  // is still the Node's. A connection still the Node's that does not answer is closed, so the Agent
  // connects again and gets a fresh `hello` and probe.
  async function probeAtOpening(socket: Socket, link: Link): Promise<void> {
    try {
      await probe(socket.data.node);
    } catch {
      if (current(socket) === link) {
        terminate(socket);
      }
      return;
    } finally {
      delete link.opening;
    }
    if (current(socket) === link) {
      openedForCalls(socket.data.node, link);
    }
  }
  function probe(node: NodeIdentity): Promise<void> {
    const link = links.get(node);
    if (!link) {
      return Promise.reject(new Error('Agent offline'));
    }
    // A probe before the `hello` is a frame the Agent takes for a wrong first frame, and closes on.
    if (!link.greeted) {
      return Promise.reject(new Error('Agent to pair again'));
    }
    if (link.pending) {
      return Promise.reject(new Error('Agent busy'));
    }
    if (!stillAccepted(link.socket)) {
      return Promise.reject(new Error('Agent credential refused'));
    }
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    const id = crypto.randomUUID();
    const finish = (failure?: string) => {
      clearTimeout(timer);
      delete link.pending;
      if (failure) {
        reject(new Error(failure));
      } else {
        resolve();
      }
    };
    const timer = setTimeout(() => finish('probe timeout'), probeTimeoutMs);
    link.pending = { finish, id };
    if (link.socket.send(writeProbe(id)) === 0) {
      finish('disconnected');
    }
    return promise;
  }
  /**
   * Sends the call `name` with `body` to the Node's Agent and waits for its answer. Never throws,
   * and no reason it gives names a credential. The call is not reached when the Node has no
   * connection open for calls, once any opening probe has settled; when the Hub no longer accepts
   * the connection's Agent credential or holds the Hub credential of its `hello`, which closes it;
   * when the connection names another version
   * than the Hub's and the call is not `update`; or when the runtime refuses the frame. A frame the
   * runtime queues counts as sent. It got no answer when none came on the same connection within
   * `timeoutMs`, or the connection closed first.
   */
  async function call(
    node: NodeIdentity,
    name: CallName,
    body: unknown,
    options: CallOptions,
  ): Promise<Exchange> {
    // A newer connection can replace the one waited on while its own opening probe is outstanding.
    let opening = links.get(node)?.opening;
    while (opening !== undefined && options.connection === undefined) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- each wait is for the current connection.
      await opening;
      opening = links.get(node)?.opening;
    }
    const link = links.get(node);
    if (link === undefined) {
      return { kind: 'not-reached', reason: 'The Node has no Agent connection.' };
    }
    if (options.connection !== undefined && options.connection !== link.connection) {
      return { kind: 'not-reached', reason: 'The verified Agent connection was replaced.' };
    }
    if (options.pairing !== undefined && options.pairing !== link.socket.data.credentialHash) {
      return { kind: 'not-reached', reason: 'The Node was paired again before the call.' };
    }
    if (!link.open) {
      return { kind: 'not-reached', reason: "The Node's Agent connection is not open for calls." };
    }
    if (!stillAccepted(link.socket)) {
      return {
        kind: 'not-reached',
        reason: 'The Hub no longer holds the pairing the connection was opened with.',
      };
    }
    const agentVersion = link.socket.data.version;
    if (agentVersion !== version && name !== 'update') {
      return {
        kind: 'not-reached',
        reason: `The Agent is at version ${agentVersion} and the Hub at version ${version}, so the Hub sends it only the update call.`,
      };
    }
    const id = crypto.randomUUID();
    const { promise, resolve } = Promise.withResolvers<Exchange>();
    const settle = (exchange: Exchange) => {
      clearTimeout(timer);
      link.calls.delete(id);
      resolve(exchange);
    };
    const timer = setTimeout(() => {
      settle({
        kind: 'no-answer',
        reason: `The Agent did not answer within ${options.timeoutMs} ms.`,
      });
      if (options.closeOnNoAnswer === true) {
        terminate(link.socket);
      }
    }, options.timeoutMs);
    link.calls.set(id, settle);
    // Bun answers 0 for a frame it dropped, -1 for one it queued, and the bytes sent otherwise.
    if (link.socket.send(writeCall(body === undefined ? { id, name } : { body, id, name })) === 0) {
      settle({ kind: 'not-reached', reason: 'The Agent connection could not take the call.' });
    }
    return promise;
  }
  /**
   * Resolves `true` as soon as the Node has a connection open for calls, and `false` once
   * `timeoutMs` passes or `signal` aborts first.
   */
  function whenOpenForCalls(
    node: NodeIdentity,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<boolean> {
    if (openForCalls(node)) {
      return Promise.resolve(true);
    }
    if (signal?.aborted === true) {
      return Promise.resolve(false);
    }
    const { promise, resolve } = Promise.withResolvers<boolean>();
    const waiters = openWaiters.get(node) ?? new Set();
    openWaiters.set(node, waiters);
    const end = (opened: boolean) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', aborted);
      waiters.delete(wake);
      if (waiters.size === 0 && openWaiters.get(node) === waiters) {
        openWaiters.delete(node);
      }
      resolve(opened);
    };
    const wake = () => end(true);
    const aborted = () => end(false);
    const timer = setTimeout(aborted, timeoutMs);
    signal?.addEventListener('abort', aborted, { once: true });
    waiters.add(wake);
    return promise;
  }
  /** Whether the Node has a connection open for calls. */
  function openForCalls(node: NodeIdentity): boolean {
    return links.get(node)?.open === true;
  }
  function connectionFor(node: NodeIdentity) {
    const link = links.get(node);
    return link?.open && stillAccepted(link.socket) ? link.connection : undefined;
  }
  // Drop even an opening connection. The replacement must complete its own hello and probe.
  async function reconnect(node: NodeIdentity, timeoutMs: number, signal?: AbortSignal) {
    const old = links.get(node);
    if (old) {
      terminate(old.socket);
    }
    if (!(await whenOpenForCalls(node, timeoutMs, signal))) {
      return undefined;
    }
    return connectionFor(node);
  }
  return {
    /** The version the Node's current connection names, or `undefined` when it has none. */
    agentVersion: (node: NodeIdentity): string | undefined => links.get(node)?.socket.data.version,
    call,
    connected: (node: NodeIdentity) => links.has(node),
    connectionFor,
    openForCalls,
    probe,
    reconnect,
    /**
     * Whether the Node's Agent refused the Hub's credential: it closed a connection at the
     * `hello`, no connection of the Node opened for calls since, and the Hub still holds the Hub
     * credential it refused.
     */
    refusedHello: (node: NodeIdentity): boolean => {
      const refusedHash = refused.get(node);
      const held = refusedHash === undefined ? undefined : credentialFor(node);
      return held !== undefined && credentialHash(held) === refusedHash;
    },
    websocket,
    whenOpenForCalls,
  };
}

/** The Hub's Agent connections, as `hubConnections` gives them. */
export type HubConnections = ReturnType<typeof hubConnections>;

/**
 * What the Hub's work needs of its Agent connections to call an Agent: the call itself, and what
 * the Hub knows of a Node's connection before it sends one. A test gives its own.
 */
export type AgentCalls = Pick<
  HubConnections,
  'agentVersion' | 'call' | 'openForCalls' | 'refusedHello' | 'whenOpenForCalls'
>;
