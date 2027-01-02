import { local, memoryOnly, readPolicies, refreshedIndexes } from './apt-native.js';
import type { Policy } from './apt-native.js';
import { linked } from './apt-sources.js';
import type { SourceHost, Source } from './apt-sources.js';

async function command(args: string[], input = '', argv0?: string) {
  try {
    const child = Bun.spawn(args, {
      ...(argv0 ? { argv0 } : {}),
      cwd: '/',
      env: {
        DEBIAN_FRONTEND: 'noninteractive',
        LC_ALL: 'C',
        PATH: '/usr/sbin:/usr/bin:/sbin:/bin',
      },
      stderr: 'pipe',
      stdin: Buffer.from(input),
      stdout: 'pipe',
    });
    const [output, errors, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    return code === 0 ? { errors, output: output.trimEnd() } : undefined;
  } catch {
    return undefined;
  }
}

// apt-config shell quotes a single quote as '\''. Decode only its assignments, never run them.
function assignment(line: string | undefined, name: string) {
  const start = `${name}='`;
  if (!line?.startsWith(start) || !line.endsWith("'") || line.length <= start.length) {
    return undefined;
  }
  const parts = line.slice(start.length, -1).split(String.raw`'\''`);
  return parts.some((part) => /['\r\uFFFD]/u.test(part)) ? undefined : parts.join("'");
}

/** Apt uses argv[0] to apply Binary::<program> settings, including the parents of relative paths. */
async function pathsFor(program: string) {
  const result = await command(
    [
      'apt-config',
      'shell',
      'BIN',
      'Binary',
      'MAIN',
      'Dir::Etc::sourcelist/f',
      'PARTS',
      'Dir::Etc::sourceparts/d',
    ],
    '',
    program,
  );
  // apt-config can exit successfully with defaults after skipping an unreadable file.
  if (!result || /^W: Unable to read /mu.test(result.errors)) {
    return undefined;
  }
  const lines = result.output.split('\n');
  if (lines.length !== 3 || assignment(lines[0], 'BIN') !== program) {
    return undefined;
  }
  const main = assignment(lines[1], 'MAIN');
  const parts = assignment(lines[2], 'PARTS');
  if (main === undefined || (main && !main.startsWith('/')) || !parts?.startsWith('/')) {
    return undefined;
  }
  return { main, parts: parts.replace(/\/$/u, '') };
}

async function paths() {
  // A fresh name gets the common settings even when apt-config has overrides of its own.
  const common = await pathsFor(`handspike-${crypto.randomUUID()}`);
  if (!common) {
    return undefined;
  }
  for (const program of ['apt-get', 'apt-cache']) {
    // eslint-disable-next-line no-await-in-loop
    const effective = await pathsFor(program);
    if (effective?.main !== common.main || effective.parts !== common.parts) {
      return undefined;
    }
  }
  return common;
}

// Read the supplied block alone. A keyring or trust database must never be created by a preview.
async function fingerprints(keys: string) {
  const result = await command(
    [
      'gpg',
      '--batch',
      '--no-options',
      '--homedir',
      '/nonexistent',
      '--no-default-keyring',
      '--keyring',
      '/dev/null',
      '--trust-model',
      'always',
      '--no-auto-check-trustdb',
      '--with-colons',
      '--show-keys',
    ],
    keys,
  );
  if (!result) {
    return undefined;
  }
  const found = new Set<string>();
  let primary = false;
  for (const line of result.output.split('\n')) {
    const fields = line.split(':');
    const kind = fields[0];
    const value = fields[9];
    if (kind === 'sec' || kind === 'ssb') {
      return undefined;
    }
    if (primary) {
      if (kind !== 'fpr' || !value || !/^(?:[0-9A-F]{40}|[0-9A-F]{64})$/u.test(value)) {
        return undefined;
      }
      found.add(value);
    }
    primary = kind === 'pub';
  }
  return primary ? undefined : [...found].toSorted();
}

async function configured(selectedFiles: string[]) {
  const result = await command([
    'apt-get',
    ...memoryOnly,
    'indextargets',
    '--no-release-info',
    '--format',
    '$(BASE_URI)\t$(SOURCESENTRY)',
  ]);
  // Apt coalesces identical targets on stdout. The second file is then visible only in a warning.
  const duplicate = result?.errors
    .split('\n')
    .some(
      (line) =>
        line.includes('is configured multiple times') &&
        selectedFiles.some((path) => line.includes(`${path}:`)),
    );
  return duplicate ? undefined : result?.output;
}

/** Let apt read the one source in this file. */
const only = (path: string) => [
  '-o',
  `Dir::Etc::sourcelist=${path}`,
  '-o',
  'Dir::Etc::sourceparts=-',
  ...memoryOnly,
];

async function lists(path: string, source: Pick<Source, 'architectures' | 'components'>) {
  const scoped = {
    ...local,
    read: async ([program, ...args]: string[]) => local.read([program!, ...only(path), ...args]),
  };
  const complete = await refreshedIndexes(scoped, source);
  const found = complete ? 'complete' : 'incomplete';
  return complete === undefined ? undefined : found;
}

// A restricted update would otherwise clean away the package lists of all the other sources.
async function refresh(path: string, source: Source) {
  const scope = only(path);
  const updated = await command([
    'apt-get',
    ...scope,
    '-o',
    'APT::Get::List-Cleanup=false',
    '-o',
    'Acquire::AllowInsecureRepositories=false',
    '-o',
    'Acquire::AllowWeakRepositories=false',
    '-o',
    'Acquire::AllowDowngradeToInsecureRepositories=false',
    '-o',
    'APT::Get::AllowUnauthenticated=false',
    'update',
    '--error-on=any',
  ]);
  return updated !== undefined && (await lists(path, source)) === 'complete';
}

async function untrusted() {
  const result = await command([
    'apt-get',
    ...memoryOnly,
    'indextargets',
    'Created-By: Packages',
    '--format',
    '$(TRUSTED)\t$(SOURCESENTRY)',
  ]);
  if (!result) {
    return undefined;
  }
  // One file can hold several entries, so look for them by `file:line`.
  const found = new Set<string>();
  for (const line of result.output.split('\n').filter(Boolean)) {
    const [, trust, entry] = /^(yes|no)\t(\/.+:\d+)$/u.exec(line) ?? [];
    if (!trust || !entry) {
      return undefined;
    }
    if (trust === 'no') {
      found.add(entry);
    }
  }
  // Apt shows a list that two entries configure for one of them only, and warns about the other.
  for (const [, ...entries] of result.errors.matchAll(
    / is configured multiple times in (\/.+:\d+) and (\/.+:\d+)$/gmu,
  )) {
    if (entries.some((entry) => found.has(entry))) {
      entries.forEach((entry) => found.add(entry));
    }
  }
  return [...new Set([...found].map((entry) => entry.replace(/:\d+$/u, '')))];
}

const view: SourceHost['view'] = async (parts, keys, native, options = {}) => {
  const main = options.main ?? '/dev/null';
  const found = new Map<string, Policy>();
  try {
    return await linked(parts, async (folder) => {
      const scope = [
        ...memoryOnly,
        '-o',
        `Dir::Etc::sourceparts=${folder}`,
        '-o',
        `Dir::Etc::sourcelist=${main}`,
      ];
      if (options.clearDefaultRelease) {
        scope.push('-o', 'APT::Default-Release=');
      }
      // Bound argv and the size of each report, and keep only one apt process resident.
      for (let offset = 0; offset < keys.length; offset += 256) {
        const ask = ['policy', ...keys.slice(offset, offset + 256)];
        // eslint-disable-next-line no-await-in-loop
        const installed = await local.read(['apt-cache', ...scope, ...ask]);
        const empty = ['-o', 'Dir::State::status=/dev/null'];
        // eslint-disable-next-line no-await-in-loop
        const listed = await local.read(['apt-cache', ...scope, ...empty, ...ask]);
        const policies =
          installed === undefined || listed === undefined
            ? undefined
            : readPolicies(installed, listed, native);
        if (!policies) {
          return undefined;
        }
        for (const [key, policy] of policies) {
          found.set(key, policy);
        }
      }
      return found;
    });
  } catch {
    return undefined;
  }
};

export const repositories: SourceHost = {
  async architectures() {
    const native = await local.read(['dpkg', '--print-architecture']);
    const foreign = await local.read(['dpkg', '--print-foreign-architectures']);
    return native && foreign !== undefined ? [native, ...foreign.split('\n')] : undefined;
  },
  configured,
  fingerprints,
  lists,
  owner: 0,
  parts: '/etc/apt/sources.list.d',
  paths,
  records: '/var/lib/handspike-apt',
  refresh,
  untrusted,
  view,
};
