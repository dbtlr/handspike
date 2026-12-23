import { declaredPath, executorPath } from './path.js';

/**
 * What a formula runs its probes and programs through. An Agent hands formulas a local
 * executor; the Hub will hand them one that works over SSH. Formulas never start a program or
 * touch a file themselves, so the same formula describes a change wherever it runs, and a test
 * runs a formula on a temporary folder with scripted programs.
 *
 * An executor acts as one account, with that account's own permissions: the account the formula's
 * stated privilege selects, which is usually the one whose state the formula manages.
 * A formula turns a home-relative `~/` path into an absolute one with `resolvePath`, against the
 * executor's home. A formula that acts as root to manage another account's state, as the Hub's
 * SSH executor does for SSH access, is given that account's home as an input and
 * builds its paths under it, never resolving `~/` against root's home.
 *
 * Every path a file method takes goes through `executorPath` first, which reads only
 * the path's text: the path must start with `/`, be well-formed Unicode, and hold no NUL; a `..`
 * part rejects; and empty parts and `.` parts are dropped, so `/a//b`, `/a/./b`, `/a/b/`, and
 * `/a/b/.` all name `/a/b`. A path that fails the rule rejects before the method reads or changes
 * anything. What is left goes to the filesystem as written: a symbolic link on the way to the
 * last part is followed, and each method says whether it follows one at the last part. A trailing
 * slash never makes a method follow one.
 *
 * Code that builds a path that reaches an executor builds a path under another with `childPath`,
 * which takes only names, one or several separated by single slashes, and so rejects an empty
 * name and a `.` or `..` part. It never uses a function that normalizes text, such as
 * `path.join`, and it concatenates only to name an entry beside a path, by adding a suffix.
 * A planner, which has no home to resolve against, builds and keeps a home-relative
 * path the same way: `declaredPath` takes `~`, or a path that starts `~/`, applies the rule to
 * what comes after the `~`, and gives `~` for the home and `~/` and the rest for any other, and
 * `childPath` builds under either.
 *
 * The rule compares nothing, so two spellings of one name that differ only in case or in Unicode
 * form are two paths to it. On a volume that ignores the difference they reach one entry. `copy`
 * and `move` tell whether two paths are one entry by asking the filesystem, not by their text,
 * and `physicalPath` reports the spelling the filesystem gives a real path.
 *
 * A name or a link target on disk that is not valid UTF-8 has no string to carry it. `list`
 * rejects a folder that holds such a name. Methods that take a real path reject one that is not
 * valid UTF-8. A guarded change refuses to recreate a link whose target is not valid UTF-8.
 * A folder copy does not check the names inside it.
 *
 * A promise rejects when the machine cannot be reached, such as over a lost SSH connection, when
 * a file change fails, such as for want of space or permission, or when a method is used on the
 * wrong kind of thing, as each method states. What a probe asks about the machine is described by
 * what the methods resolve.
 */
export type Executor = {
  /** Available only during an authorized operation. Never serialized as a run option. */
  readonly sudoAuthorized?: boolean;
  /** The run came with a password that sudo never asked for, so no program receives it. */
  readonly sudoUnconfirmed?: boolean;
  /** The home folder of the account the executor acts as, as `executorPath` gives it. */
  home: string;
  /** A fresh private folder under home. The caller removes it when finished. */
  temporaryDirectory(): Promise<string>;
  /**
   * Runs one program with its arguments, which reach it exactly as given, and no shell interprets
   * them: an executor that has to pass through a shell, as SSH does, quotes each
   * argument so the program receives it verbatim. The program sees the account's environment
   * plus `options.env`. Its `HOME` is `home` unless `options.env` sets one, so the program and
   * the executor name the home the same way. Its `PATH` is `~/.local/bin`, where programs installed
   * for the account alone land, and then the entries of the `PATH` it would otherwise
   * see, the one `options.env` sets or else the account's, without those that do not start with
   * `/`: such an entry is looked up in the working folder, which can be a workspace nobody has
   * trusted. A home that holds a colon is left off, since `PATH` would read it as two entries.
   * An isolated run instead receives the account's PATH as given, HOME and the explicit
   * environment. It discards both output streams. If a timeout is set, expiry stops the
   * program and rejects the call, as does cancellation of that bounded call.
   * A variable named `__proto__` never reaches the program: Node.js's process spawning drops it.
   *
   * Resolves `undefined` only when the program is not installed or cannot start. Cancelling the
   * run ends the program, and the run resolves once the program has ended, with the exit code it
   * ends with, so a program that ignores the request to stop keeps it pending. A non-zero exit is
   * a result, not an error, and so is a program a signal ends: its code is 128 plus the signal's
   * number.
   *
   * `program` is a bare name, found on the `PATH` the program sees, or holds a `/` and is then a
   * path that goes through the path rule. `options.cwd` goes through it too, and a symbolic link
   * at its last part is followed. A path that fails the rule rejects before the program starts.
   * The arguments are never read as paths.
   */
  run(
    program: string,
    args: readonly string[],
    options?: RunOptions,
  ): Promise<RunResult | undefined>;
  /**
   * The file's bytes, following a symbolic link, or null when nothing is at the path or a link
   * there leads to nothing. Anything there that is not a file, such as a folder or a FIFO, is an
   * error. With `options.maxBytes`, a file longer than that rejects with the error code `EFBIG`
   * before more than `maxBytes` plus one read's worth of it is held, so a caller reads a file it
   * does not trust to be small without holding all of it. Absent reads the whole file.
   */
  readFile(path: string, options?: ReadOptions): Promise<Uint8Array | null>;
  /**
   * What is at the path, or null when nothing is. A symbolic link on the way is followed, and the
   * last one is not, unless `options.follow`: then every link is followed as the filesystem does,
   * a chain that ends at nothing resolves null, and a chain that loops rejects.
   */
  stat(path: string, options?: { follow?: boolean }): Promise<FileInfo | null>;
  /**
   * The names in a folder, following a symbolic link, sorted, or null when nothing is at the path
   * or a link there leads to nothing. A file is an error, and so is a folder that holds a name
   * that is not valid UTF-8.
   */
  list(path: string): Promise<string[] | null>;
  /**
   * The path as the filesystem finds it, for naming what is there: every folder on the way that
   * exists is resolved to its real path, following each link, and the last part is kept
   * unfollowed, so a link there is named as the link. With `options.follow`, a link at the last
   * part is resolved too and named as what it leads to; one that leads to nothing, loops, or
   * leads to an entry the filesystem gives no real path for, such as a socket, or none that is
   * valid UTF-8, is named as the link. The parts below the deepest folder that exists are kept as written. A
   * loop among the links on the way rejects.
   *
   * Each resolved folder, and a last part that exists and is not a link, is spelled as the
   * filesystem's real path spells it. On macOS that is the spelling the volume stores; on a Linux
   * volume that ignores case it can be the spelling given. A real path that names another hard
   * link to the file, in another folder or under a name the folder lists beside the given one, is
   * not used, and neither is one the filesystem cannot give, as for a socket, or one in a folder
   * whose names cannot be listed: the last part is then spelled as given. A last part that is
   * named as a link, and each part that does not exist, is spelled as given.
   */
  physicalPath(path: string, options?: { follow?: boolean }): Promise<string>;
  /**
   * Changes only the expected file, link or absence. Never follows the final link. Creates parents
   * for a new entry. A backup, when requested, is created from the verified original before
   * displacement. A conflict rejects with ECHANGED and the recovery path if the displaced entry
   * could not be restored. Both destinations reject the root, and a new link target must be
   * absolute. Null as the new entry requests removal.
   *
   * A replacement exchanges the new entry with the one at the path in one step, then checks what it
   * displaced. A volume or system that cannot do that rejects with ENOTSUP, EINVAL or ENOSYS, and
   * the path keeps its entry.
   *
   * Each file it installs, the backup included, is flushed before it gets its name, and each folder
   * it changes after. So a crash or a power loss during a replacement leaves the old entry or the
   * new one at the path. Only a removal can leave the path empty with the original aside. The next
   * change at the path puts that original back, and a creation then rejects with ECHANGED. When a
   * crash left an entry that is neither the expected nor the new one, or that cannot go back because
   * something else is at the path, the next change does nothing and rejects with ECHANGED, naming
   * what was left.
   */
  guardedChange(
    path: string,
    expected: ExpectedEntry,
    next: NewEntry,
    backup?: string,
  ): Promise<void>;
  /** Installs a symbolic link to an absolute target by rename. Creates parents, never follows the final link. */
  writeLink(path: string, target: string): Promise<void>;
  /** Removes one entry without following links or descending into a folder. Folders and the root reject. */
  unlink(path: string): Promise<void>;
  /**
   * Replaces the file atomically: writes a temporary file beside it, sets its mode, and renames it
   * into place. Creates the parent folders. A symbolic link at the path is replaced, not followed.
   * The root rejects.
   */
  writeFile(path: string, content: string | Uint8Array, mode: number): Promise<void>;
  /**
   * Copies a file or a folder, recursively, keeping symbolic links as links. Creates the parent
   * folders of the target. A file copied onto a file replaces it; anything else at the target
   * rejects. A target that is the source on disk, or lies inside it, rejects before anything is
   * created. The root rejects as the source or the target.
   */
  copy(from: string, to: string): Promise<void>;
  /**
   * Renames a file or a folder into place within one folder: the folders of the source and the
   * target must have one real path, so a formula stages the source beside the target, then moves
   * it in. A symbolic link on the way to either does not matter, since a real path resolves it;
   * one folder with two real paths, as through two mounts, is two folders to a move. A move
   * between folders rejects before anything is removed, and so does one whose source or target is
   * the root. Whatever is at the target is removed first, and then the source is renamed, so
   * replacing a folder is not atomic: a formula backs the target up before it moves anything over
   * it. A symbolic link at the source is moved as a link, and one at the target is removed, not
   * what it points at. A missing source rejects and leaves the target. A source and target that
   * are the same entry, be it a file, a folder, or a symbolic link, are left as they are: the
   * same path, two hard links to one file, or two spellings of one name on a volume that ignores
   * the difference. Each folder is resolved to its real path before anything is checked or
   * changed, so a move rejects where a real path cannot be had or used, such as one longer than
   * the system takes.
   */
  move(from: string, to: string): Promise<void>;
  /**
   * Deletes a file or a folder, recursively. A symbolic link is removed, not what it points at.
   * Does nothing when nothing is at the path, as under a file. The root rejects. The folder is
   * resolved to its real path first, as in `move`, and a removal rejects in the same cases.
   */
  remove(path: string): Promise<void>;
};

/** A link is identified by the hash of its raw target, including any relative parts. */
export type ExpectedEntry = { sha256: string; mode: number } | { targetHash: string } | null;
export type NewEntry = { content: string | Uint8Array; mode: number } | { target: string } | null;

/** The code survives remote transport so a formula can identify a refused write. */
export function destinationChanged(path: string, detail = ''): Error {
  return Object.assign(
    new Error(`${path} changed since the plan; run handspike plan again${detail}`),
    { code: 'ECHANGED' },
  );
}

export type RunOptions = {
  /** Limit the environment to HOME, the account's PATH and explicit inputs. Discard program output. */
  isolated?: boolean | undefined;
  /** Reject a call that passes this deadline, stopping its program first. */
  timeoutMs?: number | undefined;
  /**
   * The working folder. Absent runs wherever the executor starts programs, so a program whose
   * result depends on its folder, such as a tool that reads a project file, is always given one.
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

export type ReadOptions = {
  /** The most bytes to return: a longer file rejects with the error code `EFBIG`. */
  maxBytes?: number | undefined;
};

export type FileInfo = {
  type: 'file' | 'directory' | 'symlink' | 'other';
  /** The permission bits, such as 0o644. */
  mode: number;
  /** The size in bytes: of the link itself for a link not followed, else of what is there. */
  size: number;
  /** Where a symbolic link points, as it is written and read as UTF-8; null for anything else. */
  linkTarget: string | null;
};

/**
 * The path every executor method would act on: a home-relative path, `~` or one starting `~/`,
 * is made absolute by putting the executor's home and the rest together as text, and the result,
 * like any other path given, goes through `executorPath`. So a `..` rejects in a
 * home-relative path as in an absolute one, and so does a path that is neither, such as `a/b` or
 * `~user/a`. Only this makes a home-relative path absolute: `declaredPath` and `childPath` keep
 * one home-relative.
 */
export function resolvePath(executor: Pick<Executor, 'home'>, path: string): string {
  const declared = declaredPath(path);
  if (!declared.startsWith('~')) {
    return declared;
  }
  // `declared` is `~` or `~/` and the rest; a home of `/` gives `//rest`, which the rule collapses.
  return executorPath(`${executorPath(executor.home)}${declared.slice(1)}`);
}

/** The file's text as UTF-8, with any byte order mark kept, or null when nothing is at the path. */
export async function readText(executor: Executor, path: string): Promise<string | null> {
  const bytes = await executor.readFile(path);
  return bytes === null ? null : new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes);
}
