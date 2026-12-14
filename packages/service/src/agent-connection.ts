import { authorizationHeader, authorizationHeaderName } from '@handspike/api/credential.js';
import { connectionPath } from '@handspike/api/paths.js';
import { formatParty, versionHeader } from '@handspike/api/version.js';

import type { verifiedHub } from './verified-hub.js';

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

/** Maintain the single outbound link, including during quiet periods between captures. */
export function connectAgent(
  peer: ReturnType<typeof verifiedHub>,
  credential: string,
  version: string,
) {
  let active: WebSocket | undefined;
  let timer: ReturnType<typeof setTimeout>;
  let delay = 1000;

  function dial() {
    const socket = openAgentSocket(peer, credential, version);
    active = socket;
    function disconnected() {
      if (active !== socket) {
        return;
      }
      active = undefined;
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
    function heard() {
      if (active !== socket) {
        return;
      }
      delay = 1000;
      watch();
    }
    timer = setTimeout(expire, 10000);
    socket.addEventListener('open', watch);
    socket.addEventListener('close', disconnected);
    socket.addEventListener('ping', heard);
    socket.addEventListener('message', ({ data }) => {
      if (active === socket && typeof data === 'string' && /^probe [0-9a-f-]{36}$/u.test(data)) {
        heard();
        socket.send(`reply ${data.slice(6)}`);
      }
    });
  }
  dial();
  function stop() {
    clearTimeout(timer);
    const socket = active;
    active = undefined;
    socket?.terminate();
  }
  return { stop };
}
