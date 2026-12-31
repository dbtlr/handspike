import { local, memoryOnly, readIndexes } from './apt-native.js';
import type { SourceHost, Source } from './apt-sources.js';

async function command(args: string[], input = '') {
  try {
    const child = Bun.spawn(args, {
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

async function configured() {
  const result = await command([
    'apt-get',
    ...memoryOnly,
    'indextargets',
    '--no-release-info',
    '--format',
    '$(REPO_URI)\t$(RELEASE)\t$(SOURCESENTRY)',
  ]);
  // Apt coalesces identical targets on stdout. The second file is then visible only in a warning.
  return result?.errors.includes('is configured multiple times') ? undefined : result?.output;
}

// A restricted update would otherwise clean away the package lists of all the other sources.
async function refresh(path: string, source: Source) {
  const scope = [
    '-o',
    `Dir::Etc::sourcelist=${path}`,
    '-o',
    'Dir::Etc::sourceparts=-',
    ...memoryOnly,
  ];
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
  if (!updated) {
    return false;
  }
  const scoped = {
    ...local,
    read: async ([program, ...args]: string[]) => local.read([program!, ...scope, ...args]),
  };
  // A successful update can still skip a requested architecture or component.
  const targets = await scoped.read([
    'apt-get',
    'indextargets',
    '--format',
    '$(METAKEY)\t$(FILENAME)',
    'Created-By: Packages',
    'Trusted: yes',
  ]);
  if (!targets) {
    return false;
  }
  const files = new Map(
    targets.split('\n').map((line) => {
      const [key, file] = line.split('\t');
      return [key, file];
    }),
  );
  const expected = source.components.flatMap((component) =>
    source.architectures.map((arch) => `${component}/binary-${arch}/Packages`),
  );
  const present = await Promise.all(
    expected.map(async (key) => {
      const file = files.get(key);
      return file && local.modified(file);
    }),
  );
  return present.every(Boolean) && (await readIndexes(scoped)).status === 'present';
}

export const repositories: SourceHost = {
  async architectures() {
    const native = await local.read(['dpkg', '--print-architecture']);
    const foreign = await local.read(['dpkg', '--print-foreign-architectures']);
    return native && foreign !== undefined ? [native, ...foreign.split('\n')] : undefined;
  },
  configured,
  fingerprints,
  owner: 0,
  parts: '/etc/apt/sources.list.d',
  records: '/var/lib/handspike-apt',
  refresh,
};
