import type { NodeIdentity } from '@handspike/api/identity.js';

type Socket = Bun.ServerWebSocket<NodeIdentity>;
type Link = {
  socket: Socket;
  heartbeat: ReturnType<typeof setInterval>;
  waiting: boolean;
  pending?: { reply: string; finish: (failure?: string) => void };
};

/** Only the socket authenticated for this Node may answer its current probe. */
export function hubConnections() {
  const links = new Map<NodeIdentity, Link>();
  function drop(socket: Socket) {
    const link = links.get(socket.data);
    if (link?.socket === socket) {
      clearInterval(link.heartbeat);
      links.delete(socket.data);
      link.pending?.finish('disconnected');
    }
  }
  const websocket: Bun.WebSocketHandler<NodeIdentity> = {
    close: drop,
    idleTimeout: 0,
    maxPayloadLength: 128,
    message(socket, message) {
      const link = links.get(socket.data);
      if (link?.socket === socket && link.pending?.reply === message) {
        link.pending.finish();
      }
    },
    open(socket) {
      const old = links.get(socket.data);
      if (old) {
        drop(old.socket);
        old.socket.terminate();
      }
      const heartbeat = setInterval(() => {
        const link = links.get(socket.data);
        if (link?.socket !== socket) {
          return;
        }
        if (link.waiting) {
          drop(socket);
          socket.terminate();
        } else {
          link.waiting = true;
          socket.ping();
        }
      }, 15000);
      links.set(socket.data, { heartbeat, socket, waiting: false });
    },
    pong(socket) {
      const link = links.get(socket.data);
      if (link?.socket === socket) {
        link.waiting = false;
      }
    },
    sendPings: false,
  };
  function probe(node: NodeIdentity): Promise<void> {
    const link = links.get(node);
    if (!link) {
      return Promise.reject(new Error('Agent offline'));
    }
    if (link.pending) {
      return Promise.reject(new Error('Agent busy'));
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
