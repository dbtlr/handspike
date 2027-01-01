import type { TaskRequest } from '@handspike/api/tasks.js';
import { expect } from 'vite-plus/test';

import { aptChanges } from '../../../examples/inventory/recipes/apt-changes.js';
import type { Reader } from '../../../examples/inventory/recipes/apt-native.js';
// A Node with apt and dpkg, without either: it answers the commands of the recipe from a table.
import type { AptRun, RunApt } from '../../../examples/inventory/recipes/apt-transaction.js';
import { aptTasks } from '../../../examples/inventory/recipes/apt-update.js';

// The reports below have the form that apt 3.0.4 on Debian 13 and apt 3.2.2 on Ubuntu 26.04 print.
// Debian order of the versions used here, oldest first.
const order = ['1.0', '2.0', '9.0', '1:1.0'];

export type World = {
  /** The paths in an archive, by its file. Otherwise a package has a folder of its own. */
  archives: Record<string, string[]>;
  /** The paths of an installed package, by name. */
  paths: Record<string, string[]>;
  /** `apt-cache policy` candidates by key; `phased` marks one that is released in phases. */
  candidates: Record<string, { version: string; phased?: boolean; statusOnly?: boolean }>;
  essential: string[];
  /** The fields of each dpkg-query line: name, architecture, status and, when known, version. */
  packages: [string, string, string, string?][];
  /** Simulation bodies by their operands, or `upgrade`. */
  simulations: Record<string, string>;
  /** The source package of a package, by name. Otherwise it has its own name. */
  sources: Record<string, string>;
};
export const ok = 'install ok installed';
const nothing = '0 upgraded, 0 newly installed, 0 to remove and 60 not upgraded.';

const own = (name: string, arch: string) => ['/usr', '/usr/share', `/usr/share/${name}-${arch}`];

export function setup(world: Partial<World>, repositories?: Reader['repositories']) {
  const {
    archives = {},
    candidates = {},
    essential = [],
    packages = [],
    paths = {},
    simulations = {},
    sources = {},
  } = world;
  const calls: string[][] = [];
  let delay = 0;
  const broken = new Set<string>();
  const files = new Map([
    ['/lists/main', 1],
    ['/var/lib/dpkg/status', 1],
  ]);
  const read = async (args: string[]): Promise<string | undefined> => {
    calls.push(args);
    const [program, ...rest] = args;
    if (broken.has(program!) || rest.some((arg) => broken.has(arg))) {
      return undefined;
    }
    if (rest[0] === '--print-architecture') {
      await Bun.sleep(delay);
      return 'arm64';
    }
    if (rest[0] === '--compare-versions') {
      const [left, right] = [order.indexOf(rest[1]!), order.indexOf(rest[3]!)];
      const holds = { eq: left === right, gt: left > right, lt: left < right }[rest[2]!];
      return holds ? '' : undefined;
    }
    if (program === '/bin/bash') {
      const file = rest.at(-1)!;
      const [name, , arch] = file.replace('/a/', '').replace('.deb', '').split('_');
      return ['', ...(archives[file] ?? own(name!, arch!))].map((path) => `.${path}`).join('\n');
    }
    if (program === 'dpkg-query' && rest.some((arg) => arg.includes('db-fsys'))) {
      return packages
        .map(([name, arch]) =>
          [`=${name}:${arch}`, ' /.', ...(paths[name] ?? own(name, arch)).map((p) => ` ${p}`)].join(
            '\n',
          ),
        )
        .join('\n');
    }
    if (program === 'dpkg-query' && rest.some((arg) => arg.includes('source:'))) {
      return packages
        .map(([name, arch]) => `${name}\t${arch}\t${sources[name] ?? name}`)
        .join('\n');
    }
    if (program === 'dpkg-query') {
      return rest.some((arg) => arg.includes('Essential'))
        ? packages
            .map(([name, arch]) => `${essential.includes(name) ? 'yes' : 'no'}no\t${name}\t${arch}`)
            .join('\n')
        : packages.map((line) => [...line, ''].slice(0, 4).join('\t')).join('\n');
    }
    if (rest.includes('indextargets')) {
      return rest.includes('Optional: yes') ? '' : '/lists/main';
    }
    if (program === 'apt-cache') {
      return rest
        .slice(rest.indexOf('policy') + 1)
        .flatMap((key) => {
          const found = candidates[key];
          const source = found?.statusOnly
            ? '        100 /var/lib/dpkg/status'
            : '        500 https://example.com/debian stable/main arm64 Packages';
          return found
            ? [
                `${key.replace(/:arm64$/u, '')}:`,
                `  Candidate: ${found.version}`,
                '  Version table:',
                `     ${found.version} 500${found.phased ? ' (phased 10%)' : ''}`,
                source,
              ]
            : [];
        })
        .join('\n');
    }
    return { install: nothing, ...simulations }[
      rest.slice(rest.indexOf('--simulate') + 1).join(' ')
    ];
  };
  const reader: Reader = {
    ...(repositories ? { repositories } : {}),
    modified: async (file) => files.get(file),
    read,
    release: async () => undefined,
  };
  /** What apt does when the recipe runs it. The test decides. */
  const apt: { run: RunApt } = {
    run: async () => {
      throw new Error('apt must not run');
    },
  };
  const change = aptChanges(reader, async (...args) => apt.run(...args), {
    everyMs: 5,
    forMs: 50,
  });
  const plan = async (
    packagesByGroup: Record<string, string[]>,
    managed = {},
    handBack = false,
  ) => {
    const reply = await change(
      Object.fromEntries(Object.entries(packagesByGroup).map(([k, v]) => [k, { packages: v }])),
      { handBack, managed },
    );
    // Every plan of this recipe asks for exact review.
    expect(reply).toHaveProperty('exact', true);
    if (!('exact' in reply)) {
      return reply;
    }
    const { exact: _, ...rest } = reply;
    return rest;
  };
  const task = aptTasks(reader, async (...args) => apt.run(...args), { everyMs: 5, forMs: 50 });
  /** Ask the task `update`: to plan, or to carry out one item. */
  const update = async ({
    groups,
    otherGroups = {},
    ...request
  }: { groups: Record<string, string[]> } & Pick<TaskRequest, 'managed'> &
    Partial<
      Pick<TaskRequest, 'input' | 'item' | 'otherGroups' | 'schedule' | 'scheduleNamesNode'>
    >) =>
    task(Object.fromEntries(Object.entries(groups).map(([k, v]) => [k, { packages: v }])), {
      allowApply: true,
      input: {},
      known: {},
      name: 'update',
      otherGroups,
      preview: false,
      schedule: null,
      settings: {},
      ...request,
    });
  /** Let dpkg take this long to name its architecture, once per listing. */
  const slow = (ms: number) => {
    delay = ms;
  };
  return { apt, broken, calls, change, files, plan, slow, task, update };
}
export const record = { adopted: false, sources: ['old'], version: '1.0' };
type Reply = Awaited<ReturnType<ReturnType<typeof setup>['plan']>>;
export const step = (reply: Reply, key: string) =>
  'steps' in reply ? reply.steps?.find((s) => s.key === key) : undefined;

export const demo = (body: string, counts: string) => `${counts} and 60 not upgraded.\n${body}`;
// What apt 3.0.4 and 3.2.2 pass to a hook with `Version "3"`, after their configuration.
export const listed = (...lines: string[]) =>
  ['VERSION 3', 'APT::Architecture=arm64', '', ...lines, ''].join('\n');
export const unpack = (name: string, from: string, to: string, arch = 'arm64') =>
  `${name} ${from} ${from === '-' ? '-' : arch} none < ${to} ${arch} none /a/${name}_${to}_${arch}.deb`;
export const configure = (name: string, from: string, to: string, arch = 'arm64') =>
  `${name} ${from} ${from === '-' ? '-' : arch} none < ${to} ${arch} none **CONFIGURE**`;
export const both = (name: string, from: string, to: string, arch?: string) => [
  unpack(name, from, to, arch),
  configure(name, from, to, arch),
];
export const ran = (run: Partial<AptRun> = {}): AptRun => ({
  asked: true,
  late: false,
  messages: '',
  ...run,
});
