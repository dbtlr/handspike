import { silenceMs } from '@handspike/api/connection.js';
import type { StatusRows } from '@handspike/api/connection.js';

import type { openState } from './state.js';

type Session = { node: string; reported: boolean; timeout?: ReturnType<typeof setTimeout> };
type Socket = Bun.ServerWebSocket<Session>;

export function connections(
  state: Awaited<ReturnType<typeof openState>>,
  warn: (message: string) => void,
) {
  const sockets = new Map<string, Socket>();
  function drop(socket: Socket) {
    clearTimeout(socket.data.timeout);
    if (sockets.get(socket.data.node) === socket) {
      sockets.delete(socket.data.node);
    }
  }
  function arm(socket: Socket) {
    clearTimeout(socket.data.timeout);
    socket.data.timeout = setTimeout(() => {
      drop(socket);
      socket.terminate();
    }, silenceMs);
  }
  const websocket: Bun.WebSocketHandler<Session> = {
    close: drop,
    maxPayloadLength: 128,
    message(socket, data) {
      const { node } = socket.data;
      if (sockets.get(node) !== socket || data !== 'heartbeat') {
        return;
      }
      try {
        state.contact(node);
      } catch {
        warn('Could not record the heartbeat. Check Hub storage.');
        drop(socket);
        socket.terminate();
        return;
      }
      socket.data.reported = true;
      arm(socket);
      socket.send('ack');
    },
    open(socket) {
      const { node } = socket.data;
      const old = sockets.get(node);
      sockets.set(node, socket);
      old?.terminate();
      arm(socket);
    },
  };
  function status(): StatusRows {
    return [...state.members].map(([node, { lastSeen }]) => {
      if (lastSeen === null) {
        return { lastSeen, node, status: 'unreported' };
      }
      return {
        lastSeen,
        node,
        status: sockets.get(node)?.data.reported ? 'connected' : 'disconnected',
      };
    });
  }
  return {
    status,
    stop() {
      for (const socket of sockets.values()) {
        drop(socket);
        socket.terminate();
      }
    },
    websocket,
  };
}
