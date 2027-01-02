import { timingSafeEqual } from 'node:crypto';
import { isIPv6 } from 'node:net';

import { namedSchedulesHeader, nodeName } from '@handspike/api/connection.js';
import { isServingName, issueServingCertificate } from '@handspike/service/hub-identity.js';
import type { RunOpenssl } from '@handspike/service/hub-identity.js';
import { serveFreshCertificate } from '@handspike/service/hub-listener.js';
import { parseListen } from '@handspike/service/listen.js';
import { ConnectionError } from '@handspike/service/operator.js';

import { connections } from './connections.js';
import type { Workspace } from './fleet.js';
import { recipeEndpoint } from './inventory.js';
import { journalStore } from './journal.js';
import { runStore } from './run-store.js';
import { scheduler } from './schedules.js';
import type { Clock } from './schedules.js';
import { workSlot } from './slot.js';
import { lockState, openState } from './state.js';
import { workQueue } from './work.js';

/** How often the Hub looks for owed work that could not run when its Node returned. */
const sweepMs = 60_000;

function authorized(req: Request, token: string) {
  const actual = Buffer.from(req.headers.get('authorization') ?? '');
  const expected = Buffer.from(`Bearer ${token}`);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export async function startHub(
  dir: string,
  listen: string,
  run: RunOpenssl,
  warn: (message: string) => void = () => {},
  workspace?: Workspace,
  clock: Clock = { everyMs: 5000, now: Date.now },
) {
  const { hostname, port } = parseListen(listen);
  if (!isServingName(hostname)) {
    throw new ConnectionError('Choose a concrete DNS name or IP address.');
  }
  const host = isIPv6(hostname) ? `[${hostname}]` : hostname;
  const url = new URL(`https://${host}:${String(port)}`);
  if (['0.0.0.0', '[::]'].includes(url.hostname)) {
    throw new ConnectionError('Choose a concrete listen address.');
  }
  const { identity, lock } = await lockState(dir, run);
  try {
    const state = openState(dir, identity);
    if (state.previous && url.origin !== state.previous.origin) {
      throw new ConnectionError(`Restart with the original Hub endpoint ${state.previous.origin}`);
    }
    const lifetime = { closed: false };
    // A certificate renewal replaces the listener and its connections. A run may outlast one.
    let current: ReturnType<typeof connections> | undefined;
    const context = {
      dir,
      journals: journalStore(dir, lifetime),
      lifetime,
      links: () => current!,
      now: clock.now,
      runs: runStore(dir, lifetime),
    };
    const slot = workSlot();
    let schedules: ReturnType<typeof scheduler> | undefined;
    const queue = workQueue({
      context,
      refresh: async () => schedules?.tick(),
      slot,
      warn,
      workspace,
    });
    const recipes = recipeEndpoint(context, queue, slot, workspace);
    const listener = await serveFreshCertificate({
      issue: () =>
        issueServingCertificate({
          anchor: state.identity,
          names: [hostname],
          run,
          workFolder: dir,
        }),
      listen(tls, replaced) {
        const links = connections(state, warn, () => void queue.sweep());
        current = links;
        const server = Bun.serve({
          async fetch(req, serverRequest) {
            const path = new URL(req.url).pathname;
            if (path.startsWith('/agent/') && req.method === 'GET') {
              const node = path.slice(7);
              const member = state.members.get(node);
              if (!member || !authorized(req, member.token)) {
                return new Response(null, { status: 401 });
              }
              const namedSchedules = req.headers.get(namedSchedulesHeader) === '1';
              if (serverRequest.upgrade(req, { data: { namedSchedules, node, reported: false } })) {
                return undefined;
              }
              return new Response(null, { status: 400 });
            }
            if (!authorized(req, state.identity.operator)) {
              return new Response(null, { status: 401 });
            }
            if (
              /^\/(?:inventory|plan|apply|run|cancel|findings|history)\//u.test(path) &&
              (req.method === 'GET' || req.method === 'POST')
            ) {
              serverRequest.timeout(req, 0);
              const body = await req.text();
              return recipes({ body, method: req.method, url: new URL(req.url) }, links);
            }
            if (path === '/status' && req.method === 'GET') {
              return Response.json(links.status());
            }
            if (path.startsWith('/pair/') && req.method === 'POST') {
              const name = nodeName.safeParse(path.slice(6));
              if (!name.success) {
                return new Response(null, { status: 400 });
              }
              if (state.members.has(name.data)) {
                return new Response(null, { status: 409 });
              }
              state.pair(name.data, url.origin);
              return new Response(null, { status: 201 });
            }
            return new Response(null, { status: 404 });
          },
          hostname,
          port: replaced ?? port,
          tls,
          websocket: links.websocket,
        });
        url.port = String(server.port);
        return {
          port: server.port!,
          stop: async () => {
            links.stop();
            await server.stop(true);
          },
        };
      },
      warn,
    });
    try {
      state.publish(url.origin);
      schedules = workspace && scheduler({ clock, context, queue, slot, warn, workspace });
    } catch (error) {
      await listener.stop();
      throw error;
    }
    const sweeper = setInterval(() => void queue.sweep(), sweepMs);
    return {
      checkOwed: queue.sweep,
      checkSchedules: async () => schedules?.check(),
      origin: url.origin,
      stop: async () => {
        lifetime.closed = true;
        clearInterval(sweeper);
        schedules?.stop();
        try {
          await listener.stop();
        } finally {
          lock.release();
        }
      },
    };
  } catch (error) {
    lock.release();
    throw error;
  }
}
