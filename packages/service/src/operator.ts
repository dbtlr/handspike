import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { credential, endpoint, statusRows } from '@handspike/api/connection.js';
import { EX_UNAVAILABLE, FatalError } from '@loomcli/core';

import { verifiedHub } from './verified-hub.js';

export class ConnectionError extends FatalError {
  override name = 'ConnectionError';
  static override readonly code = 'connection-error';
  static override readonly exitCode = EX_UNAVAILABLE;
}

export const operatorFile = endpoint.extend({ operator: credential });

export async function request(state: string, node?: string) {
  try {
    const path = join(state, 'operator.json');
    const { origin, anchor, operator } = operatorFile.parse(JSON.parse(readFileSync(path, 'utf8')));
    const peer = verifiedHub(origin, anchor);
    const response = await peer.fetch(node === undefined ? '/status' : `/pair/${node}`, {
      headers: { authorization: `Bearer ${operator}` },
      method: node === undefined ? 'GET' : 'POST',
      signal: AbortSignal.timeout(5000),
    });
    if (response.status === 409) {
      throw new ConnectionError(
        'Node already paired. Use its existing file or choose a different name.',
      );
    }
    if (!response.ok) {
      throw new ConnectionError(
        'Hub refused the request. Check the Hub state directory and its permissions.',
      );
    }
    return response;
  } catch (error) {
    if (error instanceof ConnectionError) {
      throw error;
    }
    throw new ConnectionError('Cannot reach the Hub. Check --state and start handspike-hub serve.');
  }
}

export async function readStatus(state: string) {
  const response = await request(state);
  return statusRows.parse(await response.json());
}
