import type { Channel } from '@handspike/engine/executor/remote/channel.js';
import { openRemoteExecutor } from '@handspike/engine/executor/remote/client.js';
import type { RemoteExecutorSession } from '@handspike/engine/executor/remote/client.js';

import type { SshConnect, SshConnection } from './connection.js';
import { openSshTransport } from './transport.js';
import type { SshHost, SshTransport } from './transport.js';

// `SshConnect` (connection.ts) over the SSH transport. The transport makes a Channel to an
// `executor` command per account; the protocol's client turns each into an Executor.

/**
 * The protocol's client: a session over one Channel, which stops unless the command's `hello`
 * names `version`. The engine's `openRemoteExecutor`; a test may pass another.
 */
export type ExecutorClient = (channel: Channel, version: string) => Promise<RemoteExecutorSession>;

/**
 * A connection over an open transport: each executor is the client's session over a new session
 * of the transport. Closing it closes the transport, which ends each session's input, so each
 * command ends its programs and answers its pending calls; it resolves once every session's
 * output has ended. The transport closes itself when the connection's signal is cancelled.
 */
export function sshConnection(
  transport: SshTransport,
  version: string,
  client: ExecutorClient = openRemoteExecutor,
): SshConnection {
  const sessions = new Set<RemoteExecutorSession>();
  return {
    close: async () => {
      await transport.close();
      await Promise.all([...sessions].map((session) => session.ended.catch(() => undefined)));
    },
    copy: transport.copy,
    executor: async (as) => {
      const channel = await transport.startSession(as);
      let session: RemoteExecutorSession;
      try {
        session = await client(channel, version);
      } catch (error) {
        channel.end();
        throw error;
      }
      sessions.add(session);
      void forgetWhenEnded(sessions, session);
      return session.executor;
    },
    installed: transport.installed,
    target: transport.target,
  };
}

/** Drops an ended session, so a long-lived connection holds only the open ones. */
async function forgetWhenEnded(
  sessions: Set<RemoteExecutorSession>,
  session: RemoteExecutorSession,
): Promise<void> {
  try {
    await session.ended;
  } catch {
    // A session that broke has ended too.
  }
  sessions.delete(session);
}

/** The Hub's `SshConnect`: the SSH transport, with the engine's protocol client over each session. */
export function sshConnect(host: SshHost): SshConnect {
  return async (machine, login, options) =>
    sshConnection(await openSshTransport(host, machine, login, options), options.version);
}
