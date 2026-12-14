import type { CredentialHash } from '@handspike/api/credential.js';
import type { NodeIdentity } from '@handspike/api/identity.js';

// The Hub's side of the Agent connection (ADR-0051, ADR-0053). Each Node holds at most one open
// connection, and only the socket authenticated for a Node may answer its current probe. The Hub
// checks each connection every 15 seconds with a ping, and, when it is told how, checks again that
// it still accepts the connection's credential, then and before each probe, closing a connection
// whose credential it no longer accepts: so revocation and replacement close it by the next check.

/**
 * What a connection was opened with: the Node, and the hash of the Agent credential it presented
 * when the Hub can check that credential again. A bare Node identity is never checked again.
 */
export type ConnectionData =
  | NodeIdentity
  | { readonly node: NodeIdentity; readonly credentialHash: CredentialHash };

/** Where the serving Hub records each connection's opening, its answered probe, and its closing. */
export type ConnectionRecord = {
  readonly opened: (connection: string, node: NodeIdentity) => void;
  readonly ready: (connection: string) => void;
  readonly closed: (connection: string) => void;
};

type Socket = Bun.ServerWebSocket<ConnectionData>;
type Link = {
  socket: Socket;
  connection: string;
  heartbeat: ReturnType<typeof setInterval>;
  waiting: boolean;
  pending?: { reply: string; finish: (failure?: string) => void };
};

const nodeOf = (data: ConnectionData): NodeIdentity =>
  typeof data === 'string' ? data : data.node;

/** The close code of a connection whose credential the Hub no longer accepts: a policy violation. */
const refusedCode = 1008;

/**
 * The Hub's Agent connections. With `accepts`, every check and every probe first asks whether the
 * Hub still accepts the connection's credential, and closes it when not. With `record`, each
 * connection is recorded as it opens, becomes ready and closes, and the Hub probes each connection
 * once when it opens, recording it ready when the probe is answered. `checkEvery` is the interval
 * of the check, 15 seconds unless a test shortens it.
 */
export function hubConnections({
  accepts,
  checkEvery = 15000,
  record,
}: {
  readonly accepts?: (data: ConnectionData) => boolean;
  readonly checkEvery?: number;
  readonly record?: ConnectionRecord;
} = {}) {
  const links = new Map<NodeIdentity, Link>();
  function drop(socket: Socket) {
    const link = links.get(nodeOf(socket.data));
    if (link?.socket === socket) {
      clearInterval(link.heartbeat);
      links.delete(nodeOf(socket.data));
      link.pending?.finish('disconnected');
      record?.closed(link.connection);
    }
  }
  // Closes the connection when the Hub no longer accepts its credential. Answers whether it stays.
  function stillAccepted(socket: Socket): boolean {
    if (accepts === undefined || accepts(socket.data)) {
      return true;
    }
    drop(socket);
    socket.close(refusedCode, 'unauthenticated');
    return false;
  }
  const websocket: Bun.WebSocketHandler<ConnectionData> = {
    close: drop,
    idleTimeout: 0,
    maxPayloadLength: 128,
    message(socket, message) {
      const link = links.get(nodeOf(socket.data));
      if (link?.socket === socket && link.pending?.reply === message) {
        link.pending.finish();
      }
    },
    open(socket) {
      const node = nodeOf(socket.data);
      const old = links.get(node);
      if (old) {
        drop(old.socket);
        old.socket.terminate();
      }
      const heartbeat = setInterval(() => {
        const link = links.get(node);
        if (link?.socket !== socket || !stillAccepted(socket)) {
          return;
        }
        if (link.waiting) {
          drop(socket);
          socket.terminate();
        } else {
          link.waiting = true;
          socket.ping();
        }
      }, checkEvery);
      const connection = crypto.randomUUID();
      links.set(node, { connection, heartbeat, socket, waiting: false });
      if (record !== undefined) {
        record.opened(connection, node);
        void probeAtOpening(socket, connection, record);
      }
    },
    pong(socket) {
      const link = links.get(nodeOf(socket.data));
      if (link?.socket === socket) {
        link.waiting = false;
      }
    },
    sendPings: false,
  };
  // Probes a connection that just opened, and records it ready once it answers while still open.
  // A connection that does not answer its first probe stays open and is not ready.
  async function probeAtOpening(socket: Socket, connection: string, recorder: ConnectionRecord) {
    const node = nodeOf(socket.data);
    try {
      await probe(node);
    } catch {
      return;
    }
    if (links.get(node)?.socket === socket) {
      recorder.ready(connection);
    }
  }
  function probe(node: NodeIdentity): Promise<void> {
    const link = links.get(node);
    if (!link) {
      return Promise.reject(new Error('Agent offline'));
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
    const timer = setTimeout(() => finish('probe timeout'), 5000);
    link.pending = { finish, reply: `reply ${id}` };
    if (link.socket.send(`probe ${id}`) === 0) {
      finish('disconnected');
    }
    return promise;
  }
  return { connected: (node: NodeIdentity) => links.has(node), probe, websocket };
}
