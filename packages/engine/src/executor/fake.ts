import { posix } from 'node:path';

import type { Executor, FileInfo, RunOptions, RunResult } from './executor.js';

type Entry =
  | { type: 'file'; mode: number; content: Uint8Array }
  | { type: 'directory'; mode: number }
  | { type: 'symlink'; mode: number; target: string };

export type FakeOptions = {
  home: string;
  /** Files to start with, by absolute path; their parent folders exist too. */
  files?: Record<string, string>;
  /** Scripted programs by name. A program not listed resolves `undefined`, as if not installed. */
  programs?: Record<
    string,
    (args: readonly string[], options?: RunOptions) => RunResult | undefined
  >;
};

export type FakeExecutor = Executor & {
  /** Every program run, as `[program, ...args]`, in order. */
  calls: string[][];
  /** Every file's text by absolute path, for assertions. */
  files(): Record<string, string>;
  /** Adds a symbolic link, creating its parent folders. */
  symlink(path: string, target: string): void;
};

/** An in-memory executor of files, folders, and symbolic links, behaving as the contract says. */
export function fakeExecutor(options: FakeOptions): FakeExecutor {
  const tree = new Map<string, Entry>([['/', { type: 'directory', mode: 0o755 }]]);
  const calls: string[][] = [];
  const decoder = new TextDecoder();

  const ensureParents = (path: string): void => {
    const parent = posix.dirname(path);
    if (tree.has(parent)) {
      return;
    }
    ensureParents(parent);
    tree.set(parent, { type: 'directory', mode: 0o755 });
  };
  const put = (path: string, entry: Entry): void => {
    const normal = posix.resolve(path);
    ensureParents(normal);
    tree.set(normal, entry);
  };
  /**
   * The path with every symbolic link on the way followed, and the last component's too when
   * `followLast`, or null when a folder on the way is missing or is not a folder. Each component,
   * `..` included, is taken in order against the real path so far, as the filesystem does. With
   * `create`, missing folders on the way are created, and a file or a link to nothing on the way
   * is an error.
   */
  const realPath = (
    path: string,
    walk: { followLast: boolean; create?: boolean },
    hops = { left: 40 },
  ): string | null => {
    const parts = path.split('/').filter((part) => part !== '' && part !== '.');
    let current = '/';
    for (const [index, part] of parts.entries()) {
      const folder = tree.get(current);
      if (folder === undefined && walk.create === true) {
        tree.set(current, { type: 'directory', mode: 0o755 });
      } else if (folder?.type !== 'directory') {
        if (folder !== undefined && walk.create === true) {
          throw new Error(`ENOTDIR: ${current} is not a folder`);
        }
        return null;
      }
      if (part === '..') {
        current = posix.dirname(current);
        continue;
      }
      const next = posix.join(current, part);
      const entry = tree.get(next);
      if (entry?.type !== 'symlink' || (index === parts.length - 1 && !walk.followLast)) {
        current = next;
        continue;
      }
      hops.left -= 1;
      if (hops.left < 0) {
        throw new Error(`ELOOP: too many levels of symbolic links: ${path}`);
      }
      const target = realPath(
        entry.target.startsWith('/') ? entry.target : `${current}/${entry.target}`,
        { followLast: true },
        hops,
      );
      if (walk.create === true && (target === null || !tree.has(target))) {
        throw new Error(`ENOENT: ${next} is a link to nothing`);
      }
      if (target === null) {
        return null;
      }
      current = target;
    }
    return current;
  };
  /** The paths at and under `path`, without following links. */
  const subtree = (path: string): string[] =>
    [...tree.keys()].filter((p) => p === path || p.startsWith(`${path}/`));
  const removeTree = (path: string): void => {
    for (const p of subtree(path)) {
      tree.delete(p);
    }
  };

  for (const [path, content] of Object.entries(options.files ?? {})) {
    put(path, { type: 'file', mode: 0o644, content: new TextEncoder().encode(content) });
  }

  return {
    home: options.home,
    calls,
    files: () =>
      Object.fromEntries(
        [...tree]
          .filter((e): e is [string, Extract<Entry, { type: 'file' }>] => e[1].type === 'file')
          .map(([path, entry]) => [path, decoder.decode(entry.content)]),
      ),
    symlink: (path, target) => put(path, { type: 'symlink', mode: 0o777, target }),
    async run(program, args, runOptions) {
      calls.push([program, ...args]);
      return options.programs?.[program]?.(args, runOptions);
    },
    async readFile(path) {
      const real = realPath(path, { followLast: true });
      const entry = real === null ? undefined : tree.get(real);
      if (entry === undefined) {
        return null;
      }
      if (entry.type !== 'file') {
        throw new Error(`EISDIR: ${path} is not a file`);
      }
      return Uint8Array.from(entry.content);
    },
    async stat(path, statOptions): Promise<FileInfo | null> {
      const real = realPath(path, { followLast: statOptions?.follow === true });
      const entry = real === null ? undefined : tree.get(real);
      return entry === undefined
        ? null
        : {
            type: entry.type,
            mode: entry.mode,
            linkTarget: entry.type === 'symlink' ? entry.target : null,
          };
    },
    async list(path) {
      const resolved = realPath(path, { followLast: true });
      const entry = resolved === null ? undefined : tree.get(resolved);
      if (resolved === null || entry === undefined) {
        return null;
      }
      if (entry.type !== 'directory') {
        throw new Error(`ENOTDIR: ${path} is not a folder`);
      }
      const prefix = resolved === '/' ? '/' : `${resolved}/`;
      return [...tree.keys()]
        .filter(
          (p) => p !== resolved && p.startsWith(prefix) && !p.slice(prefix.length).includes('/'),
        )
        .map((p) => p.slice(prefix.length))
        .toSorted();
    },
    async writeFile(path, content, mode) {
      const real = realPath(path, { followLast: false, create: true }) as string;
      if (tree.get(real)?.type === 'directory') {
        throw new Error(`EISDIR: ${path} is a folder`);
      }
      tree.set(real, {
        type: 'file',
        mode,
        content:
          typeof content === 'string'
            ? new TextEncoder().encode(content)
            : Uint8Array.from(content),
      });
    },
    async copy(from, to) {
      const source = realPath(from, { followLast: false });
      const sourceEntry = source === null ? undefined : tree.get(source);
      if (source === null || sourceEntry === undefined) {
        throw new Error(`ENOENT: ${from}`);
      }
      const target = realPath(to, { followLast: false, create: true }) as string;
      const existing = tree.get(target);
      if (existing !== undefined && !(existing.type === 'file' && sourceEntry.type === 'file')) {
        throw new Error(`EEXIST: ${to}`);
      }
      for (const p of subtree(source)) {
        tree.set(`${target}${p.slice(source.length)}`, structuredClone(tree.get(p) as Entry));
      }
    },
    async move(from, to) {
      const source = realPath(from, { followLast: false });
      if (source === null || !tree.has(source)) {
        throw new Error(`ENOENT: ${from}`);
      }
      const target = realPath(to, { followLast: false });
      if (target === null) {
        throw new Error(`ENOENT: the folder of ${to} does not exist`);
      }
      if (target === source) {
        return;
      }
      removeTree(target);
      const moved = subtree(source).map((p) => [p, tree.get(p) as Entry] as const);
      removeTree(source);
      for (const [p, entry] of moved) {
        tree.set(`${target}${p.slice(source.length)}`, entry);
      }
    },
    async remove(path) {
      const real = realPath(path, { followLast: false });
      if (real !== null) {
        removeTree(real);
      }
    },
  };
}
