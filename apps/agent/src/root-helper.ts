import { lstatSync } from 'node:fs';
import { connect } from 'node:net';

import { inventoryLimit, reply, unknownCommand } from '@handspike/api/inventory.js';
import { z } from 'zod';

const answer = z.union([unknownCommand, reply]);
type Asked = { answer: string } | { closed: 'before' | 'after' };

/** Why this Agent cannot use the root helper. */
export function helperProblem(socket: string, separate: boolean): string | undefined {
  if (!separate) {
    return 'Run the Agent under an account of its own, with --inventory-sudo, for privileged steps.';
  }
  try {
    const { mode, uid } = lstatSync(socket);
    // eslint-disable-next-line @loomcli/host-bypass -- The host does not name the account.
    if (uid === process.geteuid?.() && !(mode & 0o077)) {
      return undefined;
    }
    return 'The socket of the root helper must belong to the account of the Agent alone.';
  } catch {
    return 'This Node has no root helper for privileged steps. It needs Linux with systemd.';
  }
}

/** Send one request. `closed` tells whether the helper may have received it. */
async function send(socket: string, request: string, signal: AbortSignal): Promise<Asked> {
  const asked = Promise.withResolvers<Asked>();
  const chunks: Buffer[] = [];
  let sent = false;
  let size = 0;
  const peer = connect(socket, () => {
    sent = true;
    peer.end(request);
  });
  const stop = () => peer.destroy();
  signal.addEventListener('abort', stop, { once: true });
  peer.on('data', (chunk: Buffer) => {
    size += chunk.length;
    if (size > inventoryLimit) {
      peer.destroy();
    } else {
      chunks.push(chunk);
    }
  });
  // `close` follows and settles it.
  peer.on('error', () => {});
  peer.on('close', () => {
    signal.removeEventListener('abort', stop);
    const text = Buffer.concat(chunks).toString('utf8').trim();
    asked.resolve(text ? { answer: text } : { closed: sent ? 'after' : 'before' });
  });
  return asked.promise;
}

/** Ask the root helper. The change goes on there if this process ends or stops waiting. */
export async function askHelper(
  socket: string,
  request: { id: string; text: string },
  signal: AbortSignal,
) {
  const result = await send(socket, request.text, signal);
  if ('closed' in result) {
    return result.closed;
  }
  try {
    const parsed = answer.parse(JSON.parse(result.answer));
    return parsed.id === request.id ? parsed : 'after';
  } catch {
    return 'after';
  }
}
