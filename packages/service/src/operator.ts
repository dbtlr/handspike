import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { plans, attempt } from '@handspike/api/changes.js';
import { credential, endpoint, statusRows } from '@handspike/api/connection.js';
import { inventoryAnswer } from '@handspike/api/inventory.js';
import { findings, history, runs, withdrawn } from '@handspike/api/tasks.js';
import type { RunRequest } from '@handspike/api/tasks.js';
import { EX_UNAVAILABLE, FatalError } from '@loomcli/core';

import { verifiedHub } from './verified-hub.js';

export class ConnectionError extends FatalError {
  override name = 'ConnectionError';
  static override readonly code = 'connection-error';
  static override readonly exitCode = EX_UNAVAILABLE;
}

export const operatorFile = endpoint.extend({ operator: credential });

export function request(state: string, node?: string, cancelled?: AbortSignal) {
  return operatorRequest(
    state,
    node === undefined ? '/status' : `/pair/${node}`,
    node !== undefined,
    5000,
    cancelled,
  );
}

export async function readInventory(
  state: string,
  recipe: string,
  refresh: boolean,
  cancelled?: AbortSignal,
) {
  const response = await operatorRequest(state, `/inventory/${recipe}`, refresh, 90000, cancelled);
  return inventoryAnswer.parse(await response.json());
}

async function operatorRequest(
  state: string,
  route: string,
  post: boolean,
  timeout: number | null,
  cancelled?: AbortSignal,
  body?: string,
) {
  try {
    const path = join(state, 'operator.json');
    const { origin, anchor, operator } = operatorFile.parse(JSON.parse(readFileSync(path, 'utf8')));
    const peer = verifiedHub(origin, anchor);
    const response = await peer.fetch(route, {
      headers: { authorization: `Bearer ${operator}` },
      method: post ? 'POST' : 'GET',
      ...(body === undefined ? {} : { body }),
      // Bun drops a silent connection after five minutes unless told otherwise.
      ...(timeout === null ? { timeout: false } : {}),
      signal: AbortSignal.any([
        ...(timeout === null ? [] : [AbortSignal.timeout(timeout)]),
        ...(cancelled ? [cancelled] : []),
      ]),
    });
    if (response.status === 409) {
      throw new ConnectionError(
        'Node already paired. Use its existing file or choose a different name.',
      );
    }
    if (response.status === 422 && route.startsWith('/apply/')) {
      throw new ConnectionError(
        'Check history for this plan. Use a fresh plan if it was consumed or replaced.',
      );
    }
    if (response.status === 422 && route.startsWith('/cancel/')) {
      throw new ConnectionError(
        'Could not cancel, so the work may still be owed. Read history --owed for the ID, recipe and Node, and check Hub storage.',
      );
    }
    if (response.status === 422 && route.startsWith('/run/')) {
      throw new ConnectionError(
        'Check the recipe name, --node, and the Hub --fleet directory. History shows a run that started.',
      );
    }
    if (response.status === 422 || response.status === 400) {
      throw new ConnectionError(
        'Check the Hub --fleet directory, fleet.json, recipe and inventory store.',
      );
    }
    if (response.status === 429) {
      throw new ConnectionError(
        'Another refresh or change is running. Try again after it finishes.',
      );
    }
    if (!response.ok) {
      throw new ConnectionError(
        'Hub refused the request. Check the Hub state directory and its permissions.',
      );
    }
    return response;
  } catch (error) {
    cancelled?.throwIfAborted();
    if (error instanceof ConnectionError) {
      throw error;
    }
    throw new ConnectionError('Cannot reach the Hub. Check --state and start handspike-hub serve.');
  }
}

export async function readStatus(state: string, cancelled?: AbortSignal) {
  const response = await request(state, undefined, cancelled);
  return statusRows.parse(await response.json());
}

export async function planChanges(
  state: string,
  recipe: string,
  node?: string,
  handBack = false,
  cancelled?: AbortSignal,
) {
  const params = new URLSearchParams();
  if (node) {
    params.set('node', node);
  }
  if (handBack) {
    params.set('handBack', 'true');
  }
  const response = await operatorRequest(
    state,
    `/plan/${recipe}?${params.toString()}`,
    true,
    90000,
    cancelled,
  );
  return plans.parse(await response.json());
}
/** Waits for its turn and for the Node. The attempt can still be owed. */
export async function applyPlan(
  state: string,
  recipe: string,
  id: string,
  cancelled?: AbortSignal,
) {
  const response = await operatorRequest(
    state,
    `/apply/${recipe}?plan=${encodeURIComponent(id)}`,
    true,
    null,
    cancelled,
  );
  return attempt.parse(await response.json());
}
export async function readHistory(
  state: string,
  recipe: string,
  { node, owed = false }: { node?: string | undefined; owed?: boolean | undefined } = {},
  cancelled?: AbortSignal,
) {
  const params = new URLSearchParams({ ...(node ? { node } : {}), ...(owed ? { owed: '' } : {}) });
  const response = await operatorRequest(
    state,
    `/history/${recipe}?${params.toString()}`,
    false,
    5000,
    cancelled,
  );
  return history.parse(await response.json());
}
/** Withdraw what is still owed of one run or apply. */
export async function cancelWork(
  state: string,
  recipe: string,
  { id, node }: { id: string; node?: string | undefined },
  cancelled?: AbortSignal,
) {
  const params = new URLSearchParams({ id, ...(node ? { node } : {}) });
  const response = await operatorRequest(
    state,
    `/cancel/${recipe}?${params.toString()}`,
    true,
    5000,
    cancelled,
  );
  return withdrawn.parse(await response.json());
}
/** Waits as long as the run takes. The Hub finishes it even if this caller goes away. */
export async function runTask(
  state: string,
  recipe: string,
  call: RunRequest,
  cancelled?: AbortSignal,
) {
  const body = JSON.stringify(call);
  const response = await operatorRequest(state, `/run/${recipe}`, true, null, cancelled, body);
  return runs.parse(await response.json());
}
export async function readFindings(state: string, recipe: string, cancelled?: AbortSignal) {
  const response = await operatorRequest(state, `/findings/${recipe}`, false, 5000, cancelled);
  return findings.parse(await response.json());
}
