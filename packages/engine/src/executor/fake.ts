import { dirname } from 'node:path';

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
    const parent = dirname(path);
    if (tree.has(parent)) {
      return;
    }
    ensureParents(parent);
    tree.set(parent, { type: 'directory', mode: 0o755 });
  };
  const put = (path: string, entry: Entry): void => {
    ensureParents(path);
    tree.set(path, entry);
  };
  const resolveLinks = (path: string): string => {
    let current = path;
    for (let hops = 0; hops < 40; hops += 1) {
      const entry = tree.get(current);
      if (entry?.type !== 'symlink') {
        return current;
      }
      current = entry.target.startsWith('/') ? entry.target : `${dirname(current)}/${entry.target}`;
    }
    throw new Error(`too many levels of symbolic links: ${path}`);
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
      const entry = tree.get(resolveLinks(path));
      if (entry === undefined) {
        return null;
      }
      if (entry.type !== 'file') {
        throw new Error(`EISDIR: ${path} is not a file`);
      }
      return Uint8Array.from(entry.content);
    },
    async stat(path): Promise<FileInfo | null> {
      const entry = tree.get(path);
      return entry === undefined
        ? null
        : {
            type: entry.type,
            mode: entry.mode,
            linkTarget: entry.type === 'symlink' ? entry.target : null,
          };
    },
    async list(path) {
      const resolved = resolveLinks(path);
      const entry = tree.get(resolved);
      if (entry === undefined) {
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
      if (tree.get(path)?.type === 'directory') {
        throw new Error(`EISDIR: ${path} is a folder`);
      }
      put(path, {
        type: 'file',
        mode,
        content:
          typeof content === 'string'
            ? new TextEncoder().encode(content)
            : Uint8Array.from(content),
      });
    },
    async copy(from, to) {
      if (!tree.has(from)) {
        throw new Error(`ENOENT: ${from}`);
      }
      const existing = tree.get(to);
      if (
        existing !== undefined &&
        !(existing.type === 'file' && tree.get(from)?.type === 'file')
      ) {
        throw new Error(`EEXIST: ${to}`);
      }
      for (const p of subtree(from)) {
        const entry = tree.get(p) as Entry;
        put(`${to}${p.slice(from.length)}`, structuredClone(entry));
      }
    },
    async move(from, to) {
      if (!tree.has(from)) {
        throw new Error(`ENOENT: ${from}`);
      }
      removeTree(to);
      const moved = subtree(from).map((p) => [p, tree.get(p) as Entry] as const);
      removeTree(from);
      for (const [p, entry] of moved) {
        put(`${to}${p.slice(from.length)}`, entry);
      }
    },
    async remove(path) {
      removeTree(path);
    },
  };
}
