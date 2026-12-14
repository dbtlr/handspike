import { needsRenewal } from './hub-identity.js';
import type { ServingCertificate } from './hub-identity.js';

// The Hub never serves a certificate with less than 30 days left (ADR-0051). Bun cannot change the
// certificate of a listener that is open (`server.reload` changes handlers only), so the Hub
// issues another certificate and replaces its listener on the same port. The connections of the
// old listener close, and each Agent reconnects.

/** A listener the Hub opened: the port it holds, and how to close it with its connections. */
export type HubListener = {
  readonly port: number;
  readonly stop: () => Promise<void>;
};

/** How often a running Hub checks whether its certificate is due, in milliseconds. */
const checkEvery = 60 * 60 * 1000;

/**
 * Issues a serving certificate, opens a listener with it, and keeps the listener on a certificate
 * that is not due for renewal, checking every hour. `listen` opens a listener for a certificate,
 * on `port` when given, so a replacement takes the port of the listener it replaces. A renewal
 * whose certificate cannot be issued keeps the listener in place, warns, and is tried again at the
 * next check. The old listener closes before the new one opens, so when the new one cannot open,
 * the Hub opens a listener with the certificate it had, warns, and tries again at the next check.
 * A stop during a renewal waits for it and leaves no listener open. Throws when the first
 * certificate cannot be issued.
 */
export async function serveFreshCertificate({
  issue,
  listen,
  now = () => new Date(),
  warn,
}: {
  readonly issue: () => Promise<ServingCertificate>;
  readonly listen: (
    tls: Pick<ServingCertificate, 'cert' | 'key'>,
    port: number | undefined,
  ) => HubListener;
  readonly now?: () => Date;
  readonly warn: (message: string) => void;
}): Promise<{
  /** The port the listener holds, which a replacement keeps. */
  readonly port: number;
  /** Replaces the listener when its certificate is due. Answers whether it did. */
  readonly renewIfDue: () => Promise<boolean>;
  readonly stop: () => Promise<void>;
}> {
  let serving = await issue();
  let listener = listen(serving, undefined);
  const { port } = listener;
  let renewing: Promise<boolean> | undefined;
  let stopped = false;

  // Opens a listener for `next` in place of the one that was just closed. When it cannot open,
  // the Hub would be left serving nothing until the next check, so the certificate it had is put
  // back at once. Throws only when that fails as well.
  function reopen(next: ServingCertificate): boolean {
    try {
      listener = listen(next, port);
      serving = next;
      return true;
    } catch (error) {
      listener = listen(serving, port);
      throw error;
    }
  }

  async function renew(): Promise<boolean> {
    try {
      const next = await issue();
      if (stopped) {
        return false;
      }
      await listener.stop();
      // A stop that arrived while the old listener closed must not be answered with a new one.
      return stopped ? false : reopen(next);
    } catch (error) {
      warn(
        `The Hub could not replace its serving certificate, which expires at ${serving.expiresAt.toISOString()}: ${error instanceof Error ? error.message : String(error)}`,
      );
      return false;
    } finally {
      renewing = undefined;
    }
  }

  // One renewal at a time: a second call while one runs waits for the same answer.
  async function renewIfDue(): Promise<boolean> {
    if (stopped || !needsRenewal(serving, now())) {
      return false;
    }
    renewing ??= renew();
    return renewing;
  }

  const timer = setInterval(() => {
    void renewIfDue();
  }, checkEvery);
  // The check alone never keeps the process running.
  timer.unref();

  return {
    port,
    renewIfDue,
    stop: async () => {
      stopped = true;
      clearInterval(timer);
      // A renewal in flight ends first, so the listener closed here is the last one opened.
      await renewing;
      await listener.stop();
    },
  };
}
