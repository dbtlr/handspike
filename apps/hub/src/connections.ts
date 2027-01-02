import { changeWait } from '@handspike/api/changes.js';
import type { ChangeReply } from '@handspike/api/changes.js';
import { silenceMs } from '@handspike/api/connection.js';
import type { StatusRows } from '@handspike/api/connection.js';
import {
  permission,
  reply,
  inventoryLimit,
  readTimeout,
  unknownCommand,
} from '@handspike/api/inventory.js';
import type {
  Permission,
  Authority,
  InventoryCommand,
  Observation,
} from '@handspike/api/inventory.js';
import { taskTimeout } from '@handspike/api/tasks.js';
import type { TaskReply } from '@handspike/api/tasks.js';

import type { Sent } from './owed.js';
import type { openState } from './state.js';

/** `interrupted`: the connection ended first. `unknown`: the Agent no longer has the result. */
type Answer =
  | Observation
  | ChangeReply
  | TaskReply
  | 'failed'
  | 'interrupted'
  | 'refused'
  | 'unknown';
type Pending = { id: string; revision: string; finish: (result: Answer) => void };
export type Connection = { readonly namedSchedules: boolean };
type Session = Connection & {
  permit?: Permission;
  pending?: Pending | undefined;
  node: string;
  reported: boolean;
  timeout?: ReturnType<typeof setTimeout>;
};
type Socket = Bun.ServerWebSocket<Session>;

function timeLimit({ change, task }: InventoryCommand) {
  if (task) {
    return task.item?.privileged ? changeWait : taskTimeout;
  }
  return change?.reviewed ? changeWait : readTimeout;
}

export function connections(
  state: Awaited<ReturnType<typeof openState>>,
  warn: (message: string) => void,
  /** Called when a Node can take work, after its first heartbeat on a connection. */
  ready: () => void = () => {},
) {
  const sockets = new Map<string, Socket>();
  function drop(socket: Socket) {
    socket.data.pending?.finish('interrupted');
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
          const lost = unknownCommand.safeParse(body);
          if (lost.success) {
            if (lost.data.id === pending.id) {
              pending.finish('unknown');
            }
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
      const first = !socket.data.reported;
      socket.data.reported = true;
      arm(socket);
      socket.send('ack');
      if (first) {
        ready();
      }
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
  function granted(node: string, owner: Authority) {
    const session = sockets.get(node)?.data;
    const permit = session?.reported ? session.permit : undefined;
    return permit?.account === owner.account && permit.os === owner.os ? permit : undefined;
  }
  function canApply(node: string, owner: Authority) {
    return granted(node, owner)?.allowApply === true;
  }
  function allows(node: string, { authority, change, task }: InventoryCommand) {
    const needsApply = change?.reviewed || task?.item || task?.schedule;
    return (
      (!needsApply || canApply(node, authority)) &&
      (!task?.schedule || granted(node, authority)?.allowScheduled === true)
    );
  }
  /** Send one frame and wait for the answer that carries its command ID and revision. */
  async function exchange(
    socket: Socket,
    frame: string,
    { id, limit, revision }: { id: string; limit: number; revision: string },
  ) {
    const answer = Promise.withResolvers<Answer>();
    function finish(result: Answer) {
      clearTimeout(timeout);
      if (socket.data.pending?.id === id) {
        socket.data.pending = undefined;
      }
      answer.resolve(result);
    }
    const timeout = setTimeout(() => finish('failed'), limit);
    socket.data.pending = { finish, id, revision };
    if (socket.send(frame) === 0) {
      finish('interrupted');
    }
    return answer.promise;
  }
  return {
    canApply,
    /** Ask for the result of an action that was sent before, on this or an earlier connection. */
    async collect(
      node: string,
      { id, revision }: Sent,
      limit: number,
      /** The action does not end with its Agent. */
      outlives = false,
    ): Promise<Answer> {
      const socket = sockets.get(node);
      if (socket?.data.reported && !socket.data.permit) {
        // An Agent without its opt-in runs nothing, so it holds no result and does not answer. It
        // cannot ask about an action that may still run without it.
        return outlives ? 'interrupted' : 'unknown';
      }
      return socket?.data.reported
        ? exchange(socket, JSON.stringify({ collect: id, privileged: outlives || undefined }), {
            id,
            limit,
            revision,
          })
        : 'interrupted';
    },
    /** Identifies the live connection, so a run can tell that a Node reconnected. */
    connection(node: string): Connection | undefined {
      const socket = sockets.get(node);
      return socket?.data.reported ? socket.data : undefined;
    },
    async read(node: string, task: InventoryCommand): Promise<Answer> {
      const socket = sockets.get(node);
      if (!socket?.data.reported) {
        return 'interrupted';
      }
      if (socket.data.pending) {
        return 'failed';
      }
      const { permit } = socket.data;
      if (!permit || task.authority.os !== permit.os || task.authority.account !== permit.account) {
        return 'refused';
      }
      if (!allows(node, task)) {
        return 'refused';
      }
      const frame = JSON.stringify(task);
      if (Buffer.byteLength(frame) > inventoryLimit) {
        return 'failed';
      }
      const { id, revision } = task;
      return exchange(socket, frame, { id, limit: timeLimit(task), revision });
    },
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
