import type { buildTargets } from '@handspike/api/update.js';
import type { Executor } from '@handspike/engine/executor/executor.js';
import type { RemoteExecutor } from '@handspike/engine/executor/remote/client.js';
import type { Inventory } from '@handspike/engine/inventory/schema.js';

// The Hub's SSH executor (ADR-0045): a connection to one machine over OpenSSH, and executors on
// it that run the Agent build's `executor` command as one account each.

/** A machine as the Hub reaches it over SSH. */
export type SshMachine = {
  /**
   * The machine's identity, as `ssh` takes it: a DNS name, or an IP address written as OpenSSH
   * writes it. An identity OpenSSH would read as another destination is refused.
   */
  identity: string;
  port: number;
  /**
   * The host keys declared for the machine, each `<type> <base64>` as in a known_hosts line; at
   * least one. Pinned at first contact; after that they must match the pin.
   */
  hostKeys: readonly string[];
};

/**
 * The account the Hub logs in as, and the one credential it offers. A password is also that
 * account's sudo password. With a key file, the account gives root only where its sudo asks for
 * no password. A login as root needs no sudo.
 */
export type SshLogin =
  /** A bootstrap credential that is a password. It stays in the Hub's memory. */
  | { account: string; password: string }
  /** A private key file on the Hub: a bootstrap credential that is a key, or the Hub's own key. */
  | { account: string; keyFile: string };

/** The account an executor acts as. */
export type SshAccount = 'login' | 'root' | { account: string };

/** An Agent build target, as ADR-0041 names them, such as `linux-x64-musl`. */
export type BuildTarget = (typeof buildTargets)[number];

export type InspectionResult = Inventory | { readonly error: string };

export type SshConnectOptions = {
  /** On the bootstrap login only, report inspection even if a later build check refuses adoption. */
  inspection?: {
    needsFacts: readonly string[];
    report: (result: InspectionResult) => void;
  };
  /**
   * The Hub's known-hosts file, which lasts beyond the connection. Holds no key for the
   * machine's identity before first contact. A first contact checks the machine against the
   * declared keys alone and writes them here only once that check passes, so a refused first
   * contact leaves no pin.
   */
  knownHostsFile: string;
  /**
   * A folder on the Hub that only the Hub's account can read, which the connection owns while it
   * is open, for OpenSSH's control socket and the askpass program. It holds no secret. Removed
   * when the connection closes.
   */
  folder: string;
  /** The Hub's version. The connection stops unless the far `executor` command answers with it. */
  version: string;
  /** The path of the Hub's Agent build for a target, or undefined when it has none. */
  build: (target: BuildTarget) => string | undefined;
  /** Cancels the connection, as `close` does. */
  signal?: AbortSignal;
  /**
   * Which copy of the build the connection runs (ADR-0045): `root`'s, in a folder only root can
   * write, which root installs and the Hub may run as any account, under the server pattern; or
   * `login`, the login account's own private copy, which that account installs and the Hub runs
   * only as that account, for a Node that is one account. `root` when omitted.
   */
  copy?: 'root' | 'login';
};

/** One open connection to a machine, with one login. */
export type SshConnection = {
  /** The machine's build target, read after the host key check. */
  target: BuildTarget;
  /**
   * The installed copy's path on the machine, checked by SHA-256 before every start. Root may run
   * root's copy for other work, such as installing the Agent's macOS service (ADR-0033); the login
   * account's own copy runs only as that account.
   */
  installed: string;
  /** Whose copy `installed` is: root's, or the login account's own. */
  copy: 'root' | 'login';
  /**
   * An executor that acts as the account. Each call checks the installed build's SHA-256,
   * installs the build when it is missing or differs and checks its SHA-256 again, and only then
   * starts that account's `executor` command. Each executor meets the Executor contract. Rejects
   * with `ElevationRefusedError` for any account but the login when the copy is the login
   * account's own.
   */
  executor: (as: SshAccount) => Promise<Executor & Partial<Pick<RemoteExecutor, 'pairingProof'>>>;
  /**
   * Ends each executor's input, waits for each to end its programs and answer its pending calls,
   * then ends the connection and removes the connection's folder. A cancelled run resolves with
   * its program's exit code; a call still pending when its command's output ends rejects.
   */
  close: () => Promise<void>;
};

/**
 * Opens a connection with a new login. Rejects with `HostKeyRefusedError` when the machine offers
 * a key that is not pinned, or when the declared keys differ from the pin, before a credential is
 * sent or a program runs. Rejects with `UnsupportedTargetError` when the Hub has no build for the
 * machine's target, and with `LoginRefusedError` when the login is refused. A check that the Hub
 * can still log in opens a new connection.
 */
export type SshConnect = (
  machine: SshMachine,
  login: SshLogin,
  options: SshConnectOptions,
) => Promise<SshConnection>;
