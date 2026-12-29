import { lstatSync } from 'node:fs';
import { connect } from 'node:net';

import { inventoryLimit, reply, unknownCommand } from '@handspike/api/inventory.js';
import { z } from 'zod';

import { accountId } from './worker.js';
import type { WorkerHost } from './worker.js';

const answer = z.union([unknownCommand, reply]);
type Asked = { answer: string } | { closed: 'before' | 'after' };

/** Whether the Agent switches to another account for recipes. */
export async function hasOwnAccount(host: WorkerHost, account: string, sudo: boolean) {
  const recipes = sudo ? await accountId(host, account) : undefined;
  // eslint-disable-next-line @loomcli/host-bypass -- The host does not name the account.
  return recipes !== undefined && recipes !== process.geteuid?.();
}
export const sharedAccount =
  'Run the Agent under an account of its own, with --inventory-sudo, for privileged steps.';

/** Why this Agent cannot reach the root helper. */
export function helperProblem(socket: string): string | undefined {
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
  // A signal that has fired already tells no listener.
  if (signal.aborted) {
    return { closed: 'before' };
  }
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
    // The helper ends its answer with a newline.
    if (size > inventoryLimit + 1) {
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
