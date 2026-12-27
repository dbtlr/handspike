import { heartbeatMs, silenceMs } from '@handspike/api/connection.js';
import type { Pairing } from '@handspike/api/connection.js';
import { verifiedHub } from '@handspike/service/verified-hub.js';

/** A session has a single socket. Late events from a timed-out socket cannot schedule another retry. */
export function connectAgent(
  pair: Pairing,
  signal: AbortSignal,
  warn: (message: string) => void = () => {},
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
      headers: { authorization: `Bearer ${pair.token}` },
      tls: peer.tls,
    });
    let timer: ReturnType<typeof setInterval> | undefined;
    let timeout = setTimeout(disconnect, silenceMs);
    function disconnect() {
      if (close !== disconnect) {
        return;
      }
      close = undefined;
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
      heartbeat();
      timer = setInterval(heartbeat, heartbeatMs);
    });
    socket.addEventListener('message', (event) => {
      if (close !== disconnect || event.data !== 'ack') {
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
