import { changeTimeout } from '@handspike/api/changes.js';
import type { ChangeReply } from '@handspike/api/changes.js';
import { silenceMs } from '@handspike/api/connection.js';
import type { StatusRows } from '@handspike/api/connection.js';
import { permission, reply, inventoryLimit, readTimeout } from '@handspike/api/inventory.js';
import type {
  Permission,
  Authority,
  InventoryCommand,
  Observation,
} from '@handspike/api/inventory.js';

import type { openState } from './state.js';

type Answer = Observation | ChangeReply | 'failed' | 'refused';
type Pending = { id: string; revision: string; finish: (result: Answer) => void };
type Session = {
  permit?: Permission;
  pending?: Pending | undefined;
  node: string;
  reported: boolean;
  timeout?: ReturnType<typeof setTimeout>;
};
type Socket = Bun.ServerWebSocket<Session>;

export function connections(
  state: Awaited<ReturnType<typeof openState>>,
  warn: (message: string) => void,
) {
  let closed = false;
  const sockets = new Map<string, Socket>();
  function drop(socket: Socket) {
    socket.data.pending?.finish('failed');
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
    maxPayloadLength: inventoryLimit,
    message(socket, data) {
      const { node } = socket.data;
      if (sockets.get(node) !== socket) {
        return;
      }
      if (data !== 'heartbeat') {
        if (typeof data !== 'string') {
          return;
        }
        try {
          const body: unknown = JSON.parse(data);
          if (!socket.data.reported) {
            socket.data.permit = permission.parse(body);
            return;
          }
          const pending = socket.data.pending;
          if (!pending) {
            return;
          }
          const value = reply.parse(body);
          if (value.id === pending.id && value.revision === pending.revision) {
            pending.finish(value.result ?? 'failed');
          }
        } catch {
          socket.data.pending?.finish('failed');
        }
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
      if (old) {
        drop(old);
        old.terminate();
      }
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
  function canApply(node: string, owner: Authority) {
    const session = sockets.get(node)?.data;
    return (
      session?.reported === true &&
      session.permit?.account === owner.account &&
      session.permit.os === owner.os &&
      session.permit.allowApply === true
    );
  }
  return {
    canApply,
    get closed() {
      return closed;
    },
    async read(node: string, task: InventoryCommand): Promise<Answer> {
      const socket = sockets.get(node);
      if (!socket?.data.reported || socket.data.pending) {
        return 'failed';
      }
      const { permit } = socket.data;
      if (!permit || task.authority.os !== permit.os || task.authority.account !== permit.account) {
        return 'refused';
      }
      if (task.change?.reviewed && !canApply(node, task.authority)) {
        return 'refused';
      }
      const frame = JSON.stringify(task);
      if (Buffer.byteLength(frame) > inventoryLimit) {
        return 'failed';
      }
      const answer = Promise.withResolvers<Answer>();
      function finish(result: Answer) {
        clearTimeout(timeout);
        if (socket?.data.pending?.id === task.id) {
          socket.data.pending = undefined;
        }
        answer.resolve(result);
      }
      const timeout = setTimeout(
        () => finish('failed'),
        task.change?.reviewed ? changeTimeout : readTimeout,
      );
      socket.data.pending = { finish, id: task.id, revision: task.revision };
      if (socket.send(frame) === 0) {
        finish('failed');
      }
      return answer.promise;
    },
    status,
    stop() {
      closed = true;
      for (const socket of sockets.values()) {
        drop(socket);
        socket.terminate();
      }
    },
    websocket,
  };
}
