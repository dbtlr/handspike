import { existsSync } from 'node:fs';

import type { NodeIdentity } from '@handspike/api/identity.js';
import {
  applyAnswerSchema,
  noFleetConfigurationSchema,
  planAnswerSchema,
  stoppingSchema,
} from '@handspike/api/requests.js';
import type {
  ApplyAnswer,
  ApplyRequest,
  PlanAnswer,
  PlanRequest,
} from '@handspike/api/requests.js';
import { formatParty, versionHeader, versionUnsupportedSchema } from '@handspike/api/version.js';
import { EX_CONFIG, EX_UNAVAILABLE, FatalError } from '@loomcli/core';
import type { z } from 'zod';

import { NoHubDatabaseError } from '../database/open.js';
import { inventoryRefreshAnswerSchema } from '../inventory/refresh.js';
import type { InventoryRefreshAnswer } from '../inventory/refresh.js';
import { verifyAnswer } from '../network/recovery.js';
import { startAnswerSchema } from '../procedures/start.js';
import type { rollbackRequestSchema, startRequestSchema } from '../procedures/start.js';
import { operatorUpdateAnswerSchema } from '../update/operator.js';
import type { OperatorUpdateAnswer } from '../update/operator.js';
import {
  localPath,
  localProcedurePath,
  localProcedureRoute,
  localRollbackRoute,
  serveFolder,
  serveSocketFile,
} from './paths.js';
import type { LocalWork } from './paths.js';

// A Hub command's side of the serving Hub's local socket: `node apply`, `node update`,
// `node inventory --refresh`, `procedure run` and `procedure rollback` hand their work to the Hub serving
// their database, and read its answer by its schema.

/** No Hub serves the database: the socket is missing, nothing answers on it, or the Hub is stopping. */
export class HubNotServingError extends FatalError {
  static override readonly code = 'hub-not-serving';
  static override readonly exitCode = EX_UNAVAILABLE;

  constructor(message: string) {
    super(message);
    this.name = 'HubNotServingError';
  }
}

/** The serving Hub refused the command's version: it runs another build than the command. */
export class HubVersionRefusedError extends FatalError {
  static override readonly code = 'hub-version-refused';
  static override readonly exitCode = EX_UNAVAILABLE;

  constructor(message: string) {
    super(message);
    this.name = 'HubVersionRefusedError';
  }
}

/** The serving Hub has no Fleet configuration checkout it can read, so it makes no plan. */
export class ServingWithoutFleetError extends FatalError {
  static override readonly code = 'serving-without-fleet';
  static override readonly exitCode = EX_CONFIG;

  constructor(databasePath: string) {
    super(
      `The Hub serving ${databasePath} has no Fleet configuration it can read, so it makes no plan. Start handspike-hub serve with --fleet (or HANDSPIKE_HUB_FLEET) naming the folder that holds fleet/hosts; its log says why when it has one it cannot read.`,
    );
    this.name = 'ServingWithoutFleetError';
  }
}

/** The serving Hub, as a command hands it its work for a Node. */
export type LocalHub = {
  readonly verify: (
    node: NodeIdentity,
    identity: string | undefined,
    signal?: AbortSignal,
  ) => Promise<z.output<typeof verifyAnswer>>;
  /** The plan for `node`, as the CLI's plan request answers it. */
  readonly plan: (
    node: NodeIdentity,
    request: PlanRequest & { identity?: boolean },
  ) => Promise<PlanAnswer>;
  /**
   * The apply for `node`, without the grant check. A sudo password goes in the body of
   * the message, and nowhere else.
   */
  readonly apply: (
    node: NodeIdentity,
    request: ApplyRequest & { readonly identity?: string | undefined; readonly digest: string },
  ) => Promise<ApplyAnswer>;
  /** Starts a run of `procedure`; answers once it is recorded, before any of it runs. */
  readonly startProcedure: (
    procedure: string,
    request: z.input<typeof startRequestSchema>,
  ) => Promise<z.output<typeof startAnswerSchema>>;
  /** Starts a rollback of the latest attempt of `procedure`, and answers the same way. */
  readonly startRollback: (
    procedure: string,
    request: z.input<typeof rollbackRequestSchema>,
  ) => Promise<z.output<typeof startAnswerSchema>>;
  /** The update steps for `node`, as an operator's ask; answers once they end. */
  readonly update: (node: NodeIdentity, signal?: AbortSignal) => Promise<OperatorUpdateAnswer>;
  /** The inventory refresh for `node`; answers once the Agent has. */
  readonly inventory: (node: NodeIdentity, signal?: AbortSignal) => Promise<InventoryRefreshAnswer>;
};

/**
 * The Hub serving the database at `databasePath`, which must exist (`NoHubDatabaseError`
 * otherwise), reached at the socket in the database's `serve` folder by a command at `version`.
 * Each message names the version and carries no credential. A message that reaches no Hub, or one
 * the Hub answers that it is stopping, throws `HubNotServingError`; a 426 throws
 * `HubVersionRefusedError`; a plan or apply the Hub has no Fleet configuration for throws
 * `ServingWithoutFleetError`. Any other answer its schema does not read throws an `Error`.
 */
export function localHub(databasePath: string, version: string): LocalHub {
  if (!existsSync(databasePath)) {
    throw new NoHubDatabaseError(databasePath);
  }
  const socket = serveSocketFile(serveFolder(databasePath));

  async function post<Schema extends z.ZodType>(
    path: string,
    what: string,
    body: unknown,
    schema: Schema,
    signal?: AbortSignal,
  ): Promise<z.output<Schema>> {
    let response: Response;
    try {
      response = await fetch(`http://localhost${path}`, {
        body: JSON.stringify(body),
        headers: {
          'Content-Type': 'application/json',
          [versionHeader]: formatParty({ program: 'hub', version }),
        },
        method: 'POST',
        unix: socket,
        ...(signal === undefined ? {} : { signal }),
      });
    } catch {
      signal?.throwIfAborted();
      throw new HubNotServingError(
        `No Hub serves the database ${databasePath}: nothing answers at ${socket}. Start handspike-hub serve for this database, or its service, and run the command again.`,
      );
    }
    const read: unknown = await response.json().catch(() => undefined);
    if (response.status === 200) {
      const parsed = schema.safeParse(read);
      if (parsed.success) {
        return parsed.data;
      }
    }
    if (response.status === 426) {
      const refusal = versionUnsupportedSchema.safeParse(read);
      throw new HubVersionRefusedError(
        refusal.success
          ? `The Hub serving ${databasePath} refused this command: ${refusal.data.remedy}`
          : `The Hub serving ${databasePath} refused this command's version ${version}. Restart the Hub's service to serve this build, and run the command again.`,
      );
    }
    if (response.status === 503 && stoppingSchema.safeParse(read).success) {
      throw new HubNotServingError(
        `The Hub serving ${databasePath} is stopping, so it took on nothing. Run the command again once handspike-hub serve runs again.`,
      );
    }
    if (response.status === 503 && noFleetConfigurationSchema.safeParse(read).success) {
      throw new ServingWithoutFleetError(databasePath);
    }
    throw new Error(
      `The Hub serving ${databasePath} answered ${what} with HTTP ${String(response.status)}, which this command cannot read; the Hub's log may say why.`,
    );
  }

  const send = async <Schema extends z.ZodType>(
    node: NodeIdentity,
    work: LocalWork,
    body: unknown,
    schema: Schema,
    signal?: AbortSignal,
  ): Promise<z.output<Schema>> =>
    post(localPath(node, work), `the ${work} for ${node}`, body, schema, signal);

  return {
    apply: async (node, request) => send(node, 'apply', request, applyAnswerSchema),
    inventory: async (node, signal) =>
      send(node, 'inventory', {}, inventoryRefreshAnswerSchema, signal),
    plan: async (node, request) => send(node, 'plan', request, planAnswerSchema),
    startProcedure: async (procedure, request) =>
      post(
        localProcedurePath(procedure, localProcedureRoute),
        `the start of ${procedure}`,
        request,
        startAnswerSchema,
      ),
    startRollback: async (procedure, request) =>
      post(
        localProcedurePath(procedure, localRollbackRoute),
        `the start of the rollback of ${procedure}`,
        request,
        startAnswerSchema,
      ),
    update: async (node, signal) => send(node, 'update', {}, operatorUpdateAnswerSchema, signal),
    verify: async (node, identity, signal) =>
      send(node, 'verify-network', { identity }, verifyAnswer, signal),
  };
}
