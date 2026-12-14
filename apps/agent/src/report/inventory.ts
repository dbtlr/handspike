import { authorizationHeader, authorizationHeaderName } from '@handspike/api/credential.js';
import { inventorySequenceHeader } from '@handspike/api/inventory.js';
import { inventoryPath } from '@handspike/api/paths.js';
import { formatParty, versionHeader } from '@handspike/api/version.js';
import { maxInventoryBytes } from '@handspike/engine/inventory/schema.js';
import type { Inventory } from '@handspike/engine/inventory/schema.js';
import { writeFileDurably } from '@handspike/service/durable.js';

import { readStateJson } from '../state/file-system.js';
import type { Fetch } from './hub-client.js';

type Options = {
  readonly credential: string;
  readonly fetch: Fetch;
  readonly hubOrigin: string;
  readonly inspect: (signal: AbortSignal) => Promise<Inventory>;
  readonly path: string;
  readonly platform: NodeJS.Platform;
  readonly signal: AbortSignal;
  readonly version: string;
  readonly warn: (message: string) => void;
};

export type InventoryPublisher = {
  /** Wait for an inspection started after this request. A failure gives no sequence. */
  readonly refresh: () => Promise<number | undefined>;
  readonly idle: () => Promise<void>;
};

/** One inspection at a time and at most one more waiting, shared by check-ins and requests. */
export function inventoryPublisher(options: Options): InventoryPublisher {
  const { signal, warn } = options;
  let last: Promise<number | undefined> = Promise.resolve(undefined);
  let queued = false;

  async function publish(
    previousPublication: Promise<number | undefined>,
  ): Promise<number | undefined> {
    await previousPublication;
    queued = false;
    if (signal.aborted) {
      return undefined;
    }
    try {
      const read = readStateJson(options.path);
      const previous =
        read.kind === 'json' &&
        typeof read.value === 'number' &&
        Number.isSafeInteger(read.value) &&
        read.value > 0
          ? read.value
          : 0;
      const stop = AbortSignal.any([signal, AbortSignal.timeout(50_000)]);
      const sequence = await inspectAndSend(options, previous + 1, stop);
      if (sequence !== undefined) {
        return sequence;
      }
    } catch {
      // An executor error or a refused upload must not interrupt a check-in or disclose its inputs.
    }
    if (!signal.aborted) {
      warn('The Agent could not publish its inventory. It will try again at the next check-in.');
    }
    return undefined;
  }

  return {
    idle: async () => {
      await last;
    },
    refresh: () => {
      if (!queued) {
        queued = true;
        last = publish(last);
      }
      return last;
    },
  };
}

// A restore can leave the sequence behind the Hub. Start another inspection once, never
// renumber a result that the Hub has already refused as stale.
async function inspectAndSend(
  options: Options,
  sequence: number,
  stop: AbortSignal,
  retry = true,
): Promise<number | undefined> {
  stop.throwIfAborted();
  if (!Number.isSafeInteger(sequence)) {
    return undefined;
  }
  writeFileDurably(options.path, String(sequence), options.platform);
  let body: string | undefined;
  try {
    const inventory = await options.inspect(stop);
    const publication = JSON.stringify({ inventory, sequence });
    if (Buffer.byteLength(publication) <= maxInventoryBytes) {
      body = publication;
    }
  } catch {
    // Mark every fact unavailable without sending diagnostics or making old results look fresh.
  }
  stop.throwIfAborted();
  const response = await options.fetch(new URL(inventoryPath, options.hubOrigin).href, {
    body: body ?? JSON.stringify({ inventory: null, sequence }),
    headers: {
      'Content-Type': 'application/json',
      [authorizationHeaderName]: authorizationHeader(options.credential),
      [versionHeader]: formatParty({ program: 'agent', version: options.version }),
    },
    method: 'POST',
    redirect: 'manual',
    signal: AbortSignal.any([stop, AbortSignal.timeout(10_000)]),
  });
  void response.body?.cancel();
  if (response.status === 204) {
    return body === undefined ? undefined : sequence;
  }
  if (retry && response.status === 409) {
    const latest = Number(response.headers.get(inventorySequenceHeader));
    if (Number.isSafeInteger(latest) && latest >= sequence) {
      return inspectAndSend(options, latest + 1, stop, false);
    }
  }
  return undefined;
}
