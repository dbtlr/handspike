import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { credential, endpoint, statusRows } from '@handspike/api/connection.js';
import { inventoryAnswer } from '@handspike/api/inventory.js';
import { EX_UNAVAILABLE, FatalError } from '@loomcli/core';

import { verifiedHub } from './verified-hub.js';

export class ConnectionError extends FatalError {
  override name = 'ConnectionError';
  static override readonly code = 'connection-error';
  static override readonly exitCode = EX_UNAVAILABLE;
}

export const operatorFile = endpoint.extend({ operator: credential });

export function request(state: string, node?: string) {
  return operatorRequest(
    state,
    node === undefined ? '/status' : `/pair/${node}`,
    node !== undefined,
    5000,
  );
}

export async function readInventory(state: string, recipe: string, refresh: boolean) {
  const response = await operatorRequest(state, `/inventory/${recipe}`, refresh, 90000);
  return inventoryAnswer.parse(await response.json());
}

async function operatorRequest(state: string, route: string, post: boolean, timeout: number) {
  try {
    const path = join(state, 'operator.json');
    const { origin, anchor, operator } = operatorFile.parse(JSON.parse(readFileSync(path, 'utf8')));
    const peer = verifiedHub(origin, anchor);
    const response = await peer.fetch(route, {
      headers: { authorization: `Bearer ${operator}` },
      method: post ? 'POST' : 'GET',
      signal: AbortSignal.timeout(timeout),
    });
    if (response.status === 409) {
      throw new ConnectionError(
        'Node already paired. Use its existing file or choose a different name.',
      );
    }
    if (response.status === 422 || response.status === 400) {
      throw new ConnectionError(
        'Check the Hub --fleet directory, fleet.json, recipe and inventory store.',
      );
    }
    if (response.status === 429) {
      throw new ConnectionError('Another refresh is running. Try again after it finishes.');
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
