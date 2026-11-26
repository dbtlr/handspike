import { posix } from 'node:path';

/**
 * What a formula runs its probes and programs through (ADR-0032). An Agent hands formulas a local
 * executor; the Hub will hand them one that works over SSH. Formulas never start a program or
 * touch a file themselves, so the same formula describes a change wherever it runs, and a test
 * runs a formula on a temporary folder with scripted programs.
 *
 * An executor acts as one account, the one whose state the formula manages, with that account's
 * own permissions. Every path is absolute. A formula turns a home-relative `~/` path into an
 * absolute one with `resolvePath`, against that account's home.
 *
 * A promise rejects when the machine cannot be reached, such as over a lost SSH connection, when
 * a file change fails, such as for want of space or permission, or when a method is used on the
 * wrong kind of thing, as each method states. What a probe asks about the machine is described by
 * what the methods resolve.
 */
export type Executor = {
  /** The absolute home folder of the account the executor acts as. */
  home: string;
  /**
   * Runs one program with its arguments, which reach it exactly as given, and no shell interprets
   * them (ADR-0017): an executor that has to pass through a shell, as SSH does, quotes each
   * argument so the program receives it verbatim. The program sees the account's environment with
   * `~/.local/bin` first on `PATH`, where the standalone mise and native harness installs land,
   * plus `options.env`. Resolves `undefined` only when the program is not installed or cannot
   * start. Cancelling the run ends the program, and the run resolves once the program has ended,
   * with the exit code it ends with, so a program that ignores the request to stop keeps it
   * pending. A non-zero exit is a result, not an error, and so is a program a signal ends: its
   * code is 128 plus the signal's number.
   */
  run(
    program: string,
    args: readonly string[],
    options?: RunOptions,
  ): Promise<RunResult | undefined>;
  /**
   * The file's bytes, following a symbolic link, or null when nothing is at the path. A folder is
   * an error.
   */
  readFile(path: string): Promise<Uint8Array | null>;
  /**
   * What is at the path, or null when nothing is. A symbolic link on the way is followed, and the
   * last one is not, unless `options.follow`: then every link is followed as the filesystem does,
   * and a chain that ends at nothing resolves null.
   */
  stat(path: string, options?: { follow?: boolean }): Promise<FileInfo | null>;
  /**
   * The names in a folder, following a symbolic link, sorted, or null when nothing is at the path.
   * A file is an error.
   */
  list(path: string): Promise<string[] | null>;
  /**
   * The path as the filesystem finds it, for naming what is there: every folder on the way that
   * exists is resolved to its real path, following each link, so a link followed by `..` steps out
   * of the folder the link points at, and the last part is kept unfollowed, so a link there is
   * named as the link. The parts below the deepest folder that exists are kept as written; a `..`
   * among them rejects, since nothing on disk gives it a meaning yet. Resolves without a trailing
   * slash.
   */
  physicalPath(path: string): Promise<string>;
  /**
   * Replaces the file atomically: writes a temporary file beside it, sets its mode, and renames it
   * into place. Creates the parent folders. A symbolic link at the path is replaced, not followed.
   */
  writeFile(path: string, content: string | Uint8Array, mode: number): Promise<void>;
  /**
   * Copies a file or a folder, recursively, keeping symbolic links as links. Creates the parent
   * folders of the target. A file copied onto a file replaces it; anything else at the target
   * rejects. A target that is the source, or lies inside it, rejects before anything is created,
   * and so does a source or target whose last part is `.` or `..`.
   */
  copy(from: string, to: string): Promise<void>;
  /**
   * Renames a file or a folder into place within one folder: the source and the target must be in
   * the same folder, so a formula stages the source beside the target, then moves it in. A move
   * between folders, or one whose source or target ends in `.` or `..`, rejects before anything is
   * removed. Whatever is at the target is removed first,
   * and then the source is renamed, so replacing a folder is not atomic: a formula backs the target
   * up before it moves anything over it. A missing source rejects and leaves the target. A source
   * and target that are the same file or folder are left as they are.
   */
  move(from: string, to: string): Promise<void>;
  /**
   * Deletes a file or a folder, recursively. A symbolic link is removed, not what it points at.
   * Does nothing when nothing is at the path, as under a file.
   */
  remove(path: string): Promise<void>;
};

export type RunOptions = {
  /**
   * The working folder, absolute. Absent runs wherever the executor starts programs, so a
   * program whose result depends on its folder, such as mise, is always given one.
   */
  cwd?: string | undefined;
  /** Text sent to the program's standard input. */
  input?: string | undefined;
  /** Variables added to the environment for this program. */
  env?: Record<string, string> | undefined;
};

/** What one program produced. */
export type RunResult = {
  code: number;
  stdout: string;
  stderr: string;
};

export type FileInfo = {
  type: 'file' | 'directory' | 'symlink' | 'other';
  /** The permission bits, such as 0o644. */
  mode: number;
  /** Where a symbolic link points, as it is written; null for anything else. */
  linkTarget: string | null;
};

/**
 * Makes a home-relative path, `~` or one starting `~/`, absolute against the executor's home.
 * The result is normalized as text, so a `..` removes the name before it even when that name is a
 * linked folder, as `path.join` does. Other paths pass through.
 */
export function resolvePath(executor: Pick<Executor, 'home'>, path: string): string {
  return path === '~'
    ? executor.home
    : path.startsWith('~/')
      ? posix.join(executor.home, path.slice(2))
      : path;
}

/** The file's text as UTF-8, with any byte order mark kept, or null when nothing is at the path. */
export async function readText(executor: Executor, path: string): Promise<string | null> {
  const bytes = await executor.readFile(path);
  return bytes === null ? null : new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes);
}
