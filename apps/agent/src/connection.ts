import { heartbeatMs, namedSchedulesHeader, silenceMs } from '@handspike/api/connection.js';
import type { Pairing } from '@handspike/api/connection.js';
import { inventoryLimit } from '@handspike/api/inventory.js';
import { verifiedHub } from '@handspike/service/verified-hub.js';

import type { InventoryRunner } from './inventory.js';

/** A session has a single socket. Late events from a timed-out socket cannot schedule another retry. */
export function connectAgent(
  pair: Pairing,
  signal: AbortSignal,
  warn: (message: string) => void = () => {},
  inventory?: InventoryRunner,
) {
  const peer = verifiedHub(pair.origin, pair.anchor);
  const url = new URL(`/agent/${pair.node}`, peer.origin);
  url.protocol = 'wss:';
  let delay = 500;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let close: (() => void) | undefined;

  function dial() {
    if (signal.aborted) {
      return;
    }
    const socket = new WebSocket(url, {
      headers: { authorization: `Bearer ${pair.token}`, [namedSchedulesHeader]: '1' },
      tls: peer.tls,
    });
    const session = new AbortController();
    let timer: ReturnType<typeof setInterval> | undefined;
    let timeout = setTimeout(disconnect, silenceMs);
    function disconnect() {
      if (close !== disconnect) {
        return;
      }
      close = undefined;
      session.abort();
      clearInterval(timer);
      clearTimeout(timeout);
      socket.terminate();
      if (signal.aborted) {
        return;
      }
      if (delay === 500) {
        warn('Connection lost or refused. Check the Hub and pairing. Retrying.');
      }
      retry = setTimeout(dial, delay);
      delay = Math.min(delay * 2, 15000);
    }
    close = disconnect;
    function heartbeat() {
      if (socket.readyState === WebSocket.OPEN) {
        socket.send('heartbeat');
      }
    }
    socket.addEventListener('open', () => {
      if (close !== disconnect) {
        return;
      }
      if (inventory) {
        socket.send(JSON.stringify(inventory.permit));
      }
      heartbeat();
      timer = setInterval(heartbeat, heartbeatMs);
    });
    async function answerInventory(data: string, runner: InventoryRunner) {
      try {
        const answer = await runner.run(JSON.parse(data), session.signal, signal);
        if (close === disconnect && socket.readyState === WebSocket.OPEN) {
          socket.send(answer);
        }
      } catch {
        warn('Cannot answer a request of the Hub.');
      }
    }
    socket.addEventListener('message', (event) => {
      if (close !== disconnect) {
        return;
      }
      if (event.data !== 'ack') {
        if (
          !inventory ||
          typeof event.data !== 'string' ||
          Buffer.byteLength(event.data) > inventoryLimit
        ) {
          return;
        }
        void answerInventory(event.data, inventory);
        return;
      }
      delay = 500;
      clearTimeout(timeout);
      timeout = setTimeout(disconnect, silenceMs);
    });
    socket.addEventListener('close', disconnect);
    socket.addEventListener('error', disconnect);
  }

  signal.addEventListener(
    'abort',
    () => {
      clearTimeout(retry);
      close?.();
    },
    { once: true },
  );
  dial();
}
