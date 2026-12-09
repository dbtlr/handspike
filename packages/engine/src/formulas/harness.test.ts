import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { parse, stringify } from 'smol-toml';
import { expect, test } from 'vite-plus/test';

import { redacted } from '../capture/redact.js';
import type { Executor, RunResult } from '../executor/executor.js';
import { scriptedExecutor } from '../executor/scripted.js';
import type { ScriptedProgram } from '../executor/scripted.js';
import { recheckOf, recordOf } from '../formula/drift-testing.js';
import { operation } from '../formula/formula.js';
import type { Operation } from '../formula/formula.js';
import { describeOperation, runOperations } from '../formula/run.js';
import { codex as codexAdapter } from '../harness/codex.js';
import { adapters } from '../harness/index.js';
import { entryInputsFor, harnessEntry } from './harness.js';
import type { EntryInputs } from './harness.js';
import { builtInFormulas } from './index.js';

const home = () => makeScratchDirectory('harness-entry');

const ok: RunResult = { code: 0, stdout: '', stderr: '' };

const read = (dir: string, file: string): Record<string, any> =>
  JSON.parse(readFileSync(join(dir, file), 'utf8'));
const write = (dir: string, file: string, data: unknown) => {
  mkdirSync(dirname(join(dir, file)), { recursive: true });
  writeFileSync(join(dir, file), typeof data === 'string' ? data : JSON.stringify(data));
};

/**
 * A scripted Claude Code CLI over real files: `mcp add-json` and `mcp remove` change ~/.claude.json,
 * `plugin marketplace add` and `plugin install` change the files under ~/.claude/plugins.
 */
function claudeCli(dir: string): ScriptedProgram {
  const edit = (file: string, change: (data: Record<string, any>) => void) => {
    const path = join(dir, file);
    const data = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {};
    change(data);
    write(dir, file, data);
  };
  return (args) => {
    const [a, b, c, d] = args;
    if (a === 'mcp' && b === 'add-json') {
      edit('.claude.json', (data) => {
        data.mcpServers = { ...data.mcpServers, [c!]: { type: 'stdio', ...JSON.parse(d!) } };
      });
    } else if (a === 'mcp' && b === 'remove') {
      edit('.claude.json', (data) => {
        delete data.mcpServers?.[c!];
      });
    } else if (a === 'plugin' && b === 'marketplace') {
      edit('.claude/plugins/known_marketplaces.json', (data) => {
        // The marketplace's own name is the last part of its repository.
        data[args[3]!.split('/').pop()!] = { source: { source: 'github', repo: args[3] } };
      });
    } else if (a === 'plugin' && b === 'install') {
      edit('.claude/plugins/installed_plugins.json', (data) => {
        data.plugins = { ...data.plugins, [c!]: [{ scope: 'user', version: '1' }] };
      });
    } else {
      return { code: 2, stdout: '', stderr: 'usage' };
    }
    return ok;
  };
}

function run(
  dir: string,
  programs: Record<string, ScriptedProgram>,
  ops: Operation[],
  secrets: string[] = [],
  wrap: (executor: Executor) => Executor = (e) => e,
) {
  const executor = scriptedExecutor(dir, programs);
  return {
    executor,
    results: runOperations(
      {
        executor: wrap(executor),
        formulas: builtInFormulas,
        backupDir: join(dir, 'backups'),
        secrets,
        starting: async () => {},
      },
      ops,
    ),
  };
}

/** The operation for an entry, with the CLI arguments its harness's adapter builds from the declaration. */
function entryOp(
  inputs: Pick<EntryInputs, 'harness' | 'section' | 'key' | 'declared'>,
  requires: string[] = [],
): Operation {
  const adapter = adapters.find((a) => a.name === inputs.harness)!;
  const built = entryInputsFor(adapter, inputs.section, inputs.key, inputs.declared);
  if ('error' in built) {
    throw new Error(built.error);
  }
  return operation(harnessEntry, built, requires);
}

const mcp = (
  declared: EntryInputs['declared'],
  over: Partial<EntryInputs> = {},
  key = 'db',
): Operation =>
  entryOp({
    harness: 'claude',
    section: 'mcpServers',
    key,
    declared,
    ...over,
  });

test('harness.entry is named for the harness, the section, and the key, and describes no value', () => {
  const op = mcp({ command: 'db-mcp', env: { API_TOKEN: 'example-token-value' } });
  expect(op.id).toBe('harness.entry:claude/mcpServers/db');
  expect([harnessEntry.privilege, harnessEntry.version]).toEqual(['user', 2]);
  expect(describeOperation(builtInFormulas, op)).toBe('claude: add MCP server db');
});

test('a missing MCP server is added with the harness CLI after backing up the file the CLI writes', async () => {
  const dir = home();
  write(dir, '.claude.json', { numStartups: 3 });
  const { executor, results } = run(dir, { claude: claudeCli(dir) }, [mcp({ command: 'db-mcp' })]);
  expect((await results).map((r) => r.status)).toEqual(['completed']);
  expect(executor.calls).toEqual([
    ['claude', 'mcp', 'add-json', 'db', '{"command":"db-mcp"}', '--scope', 'user'],
  ]);
  expect(read(dir, '.claude.json').mcpServers.db.command).toBe('db-mcp');
  expect(read(dir, 'backups/home/.claude.json')).toEqual({ numStartups: 3 });
});

test('an MCP server that differs is removed, then added, and keys the harness added itself are ignored', async () => {
  const dir = home();
  write(dir, '.claude.json', { mcpServers: { db: { command: 'old' }, web: { command: 'w' } } });
  const { executor, results } = run(dir, { claude: claudeCli(dir) }, [mcp({ command: 'db-mcp' })]);
  expect((await results).map((r) => r.status)).toEqual(['completed']);
  expect(executor.calls.map((c) => c.slice(0, 3))).toEqual([
    ['claude', 'mcp', 'remove'],
    ['claude', 'mcp', 'add-json'],
  ]);
  expect(read(dir, '.claude.json').mcpServers.web).toEqual({ command: 'w' });

  // The harness adds `type`; the declared leaves still match, so nothing runs.
  const again = run(dir, { claude: claudeCli(dir) }, [mcp({ command: 'db-mcp' })]);
  expect((await again.results).map((r) => [r.status, r.detail])).toEqual([
    ['completed', 'already holds'],
  ]);
  expect(again.executor.calls).toEqual([]);
});

test('a live secret equal to the declared one completes with nothing applied', async () => {
  const dir = home();
  write(dir, '.claude.json', {
    mcpServers: {
      db: { type: 'stdio', command: 'db-mcp', env: { API_TOKEN: 'example-token-value' } },
    },
  });
  const op = mcp({ command: 'db-mcp', env: { API_TOKEN: 'example-token-value' } });
  const { executor, results } = run(dir, { claude: claudeCli(dir) }, [op]);
  expect((await results).map((r) => [r.status, r.detail])).toEqual([
    ['completed', 'already holds'],
  ]);
  expect(executor.calls).toEqual([]);
  expect(existsSync(join(dir, 'backups'))).toBe(false);
});

test('a path written with ~/ reaches the CLI as written, and holds once the CLI has stored it', async () => {
  const dir = home();
  const declared = { command: '~/bin/db-mcp' };
  const op = mcp(declared);
  const { executor, results } = run(dir, { claude: claudeCli(dir) }, [op]);
  expect((await results).map((r) => r.status)).toEqual(['completed']);
  // What the harness does with `~/` is its own to decide: handspike hands it over unchanged.
  expect(executor.calls[0]?.[4]).toBe('{"command":"~/bin/db-mcp"}');
  expect(read(dir, '.claude.json').mcpServers.db.command).toBe('~/bin/db-mcp');
  const again = run(dir, { claude: claudeCli(dir) }, [op]);
  expect((await again.results).map((r) => r.detail)).toEqual(['already holds']);
});

test('a secret in the declaration reaches no description, detail, or finding', async () => {
  const dir = home();
  const secret = 'example-token-value';
  const op = mcp({ command: 'db-mcp', env: { API_TOKEN: secret } });
  expect(JSON.stringify(describeOperation(builtInFormulas, op))).not.toContain(secret);

  const echoing: ScriptedProgram = (args) => ({
    code: 1,
    stdout: '',
    stderr: `Error: bad ${args.join(' ')}`,
  });
  const failed = await run(dir, { claude: echoing }, [op]).results;
  expect(failed.map((r) => r.status)).toEqual(['failed']);
  expect(JSON.stringify(failed)).not.toContain(secret);

  write(dir, '.claude.json', '{ broken');
  const unknown = await run(dir, { claude: echoing }, [op]).results;
  expect(JSON.stringify(unknown)).not.toContain(secret);
});

test('one harness is read once for every entry in a run', async () => {
  const dir = home();
  write(dir, '.claude.json', { mcpServers: {} });
  let reads = 0;
  const { results } = run(
    dir,
    { claude: claudeCli(dir) },
    [mcp({ command: 'a' }, {}, 'a'), mcp({ command: 'b' }, {}, 'b')],
    [],
    (executor) => ({
      ...executor,
      readFile: async (path) => {
        reads += path.endsWith('.claude.json') ? 1 : 0;
        return executor.readFile(path);
      },
    }),
  );
  expect((await results).map((r) => r.status)).toEqual(['completed', 'completed']);
  // a's probe and a's verify read it; b's probe reuses what a's verify read; b's verify reads it.
  expect(reads).toBe(3);
});

test('marketplaces and plugins are driven through the CLI, and a differing plugin is not guessed at', async () => {
  const dir = home();
  const market = entryOp({
    harness: 'claude',
    section: 'marketplaces',
    key: 'm',
    declared: { source: 'github', repo: 'o/m' },
  });
  const plugin = entryOp(
    {
      harness: 'claude',
      section: 'plugins',
      key: 'p@m',
      declared: {},
    },
    [market.id],
  );
  const { results } = run(dir, { claude: claudeCli(dir) }, [market, plugin]);
  expect((await results).map((r) => r.status)).toEqual(['completed', 'completed']);
  expect(read(dir, '.claude/plugins/known_marketplaces.json')).toEqual({
    m: { source: { source: 'github', repo: 'o/m' } },
  });

  const differing = entryOp({
    harness: 'claude',
    section: 'plugins',
    key: 'p@m',
    declared: { scope: 'project' },
  });
  const second = run(dir, { claude: claudeCli(dir) }, [differing]);
  const [result] = await second.results;
  expect(result?.status).toBe('failed');
  expect(second.executor.calls).toEqual([]);
});

test('a Codex entry runs through mise exec and is read from config.toml', async () => {
  const dir = home();
  const codex: ScriptedProgram = (args) => {
    // args: exec -- codex mcp add <name> -- <command>
    const [program, a, b, name] = args.slice(2);
    expect([program, a, b]).toEqual(['codex', 'mcp', 'add']);
    const path = join(dir, '.codex/config.toml');
    mkdirSync(dirname(path), { recursive: true });
    const data = existsSync(path) ? parse(readFileSync(path, 'utf8')) : {};
    writeFileSync(path, stringify({ ...data, mcp_servers: { [name!]: { command: args.at(-1) } } }));
    return ok;
  };
  const op = entryOp({
    harness: 'codex',
    section: 'mcpServers',
    key: 'db',
    declared: { command: 'db-mcp' },
  });
  const { executor, results } = run(dir, { mise: codex }, [op]);
  expect((await results).map((r) => r.status)).toEqual(['completed']);
  expect(executor.calls).toEqual([
    ['mise', 'exec', '--', 'codex', 'mcp', 'add', 'db', '--', 'db-mcp'],
  ]);
  expect(parse(readFileSync(join(dir, '.codex/config.toml'), 'utf8'))).toEqual({
    mcp_servers: { db: { command: 'db-mcp' } },
  });
});

test('a live file it does not know, a section the harness has no store for, and a missing CLI each fail', async () => {
  const dir = home();
  write(dir, '.claude.json', '{ broken');
  const broken = await run(dir, { claude: claudeCli(dir) }, [mcp({ command: 'x' })]).results;
  expect([broken[0]?.status, broken[0]?.detail]).toEqual([
    'failed',
    expect.stringContaining('does not know this shape'),
  ]);

  write(dir, '.claude.json', { mcpServers: ['db'] });
  const notTable = await run(dir, { claude: claudeCli(dir) }, [mcp({ command: 'x' })]).results;
  expect(notTable[0]?.status).toBe('failed');

  // No adapter builds arguments for a section its harness has no store for; a run handed one fails.
  const grokPlugin = operation(harnessEntry, {
    harness: 'grok',
    section: 'plugins',
    key: 'p',
    declared: {},
    add: ['plugin', 'install', 'p'],
  });
  const none = await run(dir, {}, [grokPlugin]).results;
  expect([none[0]?.status, none[0]?.detail]).toEqual([
    'failed',
    expect.stringContaining('does not know this shape'),
  ]);

  const clean = home();
  const missing = await run(clean, {}, [mcp({ command: 'x' })]).results;
  expect([missing[0]?.status, missing[0]?.detail]).toEqual([
    'failed',
    expect.stringContaining('claude is not installed'),
  ]);
});

test('a CLI that exits non-zero fails the entry and says why', async () => {
  const dir = home();
  const refusing: ScriptedProgram = () => ({
    code: 1,
    stdout: '',
    stderr: 'Error: no such marketplace',
  });
  const [result] = await run(dir, { claude: refusing }, [mcp({ command: 'x' })]).results;
  expect([result?.status, result?.detail]).toEqual([
    'failed',
    expect.stringContaining('no such marketplace'),
  ]);
});

/** A scripted Codex CLI over config.toml, run through `mise exec -- codex`: env and args stored as given. */
function codexCli(dir: string): ScriptedProgram {
  return (all) => {
    const args = all.slice(3);
    const path = join(dir, '.codex/config.toml');
    const data: Record<string, any> = existsSync(path) ? parse(readFileSync(path, 'utf8')) : {};
    if (args[0] === 'mcp' && args[1] === 'add') {
      const env: Record<string, string> = {};
      let i = 3;
      while (args[i] === '--env') {
        const [k, ...v] = args[i + 1]!.split('=');
        env[k!] = v.join('=');
        i += 2;
      }
      const [, command, ...rest] = args.slice(i);
      data.mcp_servers = {
        ...data.mcp_servers,
        [args[2]!]: {
          command,
          ...(rest.length > 0 ? { args: rest } : {}),
          ...(Object.keys(env).length > 0 ? { env } : {}),
        },
      };
    } else if (args[0] === 'mcp' && args[1] === 'remove') {
      delete data.mcp_servers?.[args[2]!];
    } else {
      return { code: 2, stdout: '', stderr: 'usage' };
    }
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, stringify(data));
    return ok;
  };
}

const codexMcp = (declared: EntryInputs['declared'], key = 'db'): Operation =>
  entryOp({ harness: 'codex', section: 'mcpServers', key, declared });

test('the inputs carry the entry, its declaration, and the CLI arguments that add and remove it', () => {
  const inputs = { harness: 'claude', section: 'mcpServers', key: 'db', declared: {} };
  expect(harnessEntry.inputs.safeParse(inputs).success).toBe(false);
  expect(harnessEntry.inputs.safeParse({ ...inputs, add: ['mcp', 'add'] }).success).toBe(true);
  expect(
    harnessEntry.inputs.safeParse({ ...inputs, add: ['mcp', 'add'], remove: ['mcp', 'remove'] })
      .success,
  ).toBe(true);
  expect(mcp({ command: 'db-mcp' }).inputs).toMatchObject({
    add: ['mcp', 'add-json', 'db', '{"command":"db-mcp"}', '--scope', 'user'],
    remove: ['mcp', 'remove', 'db', '--scope', 'user'],
  });
});

test('a ~/ path inside a Codex env value reaches the CLI as written, and a second run holds', async () => {
  const dir = home();
  const op = codexMcp({ command: 'db-mcp', env: { DATA_DIR: '~/data' } });
  const { executor, results } = run(dir, { mise: codexCli(dir) }, [op]);
  expect((await results).map((r) => [r.status, r.detail])).toEqual([
    ['completed', expect.stringContaining('added MCP server db')],
  ]);
  expect(executor.calls[0]).toContain('DATA_DIR=~/data');
  const again = run(dir, { mise: codexCli(dir) }, [op]);
  expect((await again.results).map((r) => r.detail)).toEqual(['already holds']);
  expect(again.executor.calls).toEqual([]);
});

test('a command and an argument written with ~/ reach the CLI as written', async () => {
  const dir = home();
  const op = codexMcp({ command: '~/bin/db-mcp', args: ['~/data', '--root=~/x'] });
  const { executor, results } = run(dir, { mise: codexCli(dir) }, [op]);
  expect((await results).map((r) => r.status)).toEqual(['completed']);
  expect(executor.calls[0]?.slice(-3)).toEqual(['~/bin/db-mcp', '~/data', '--root=~/x']);
});

test('an argument that looks like JSON reaches the CLI byte for byte', async () => {
  for (const arg of ['{"limit":  1.0}', '{"root":"~/data"}']) {
    const dir = home();
    const op = codexMcp({ command: 'node', args: ['server.js', arg] });
    const { executor, results } = run(dir, { mise: codexCli(dir) }, [op]);
    expect((await results).map((r) => r.status)).toEqual(['completed']);
    expect(executor.calls[0]?.at(-1)).toBe(arg);
  }
});

test('a TOML table among the declared leaves holds once it is there', async () => {
  const dir = home();
  write(
    dir,
    '.codex/config.toml',
    '[mcp_servers.db]\ncommand = "db-mcp"\nenv = {}\nx = [{ a = 1 }]\n',
  );
  const { executor, results } = run(dir, { mise: codexCli(dir) }, [
    codexMcp({ command: 'db-mcp', env: {}, x: [{ a: 1 }] }),
  ]);
  expect((await results).map((r) => r.detail)).toEqual(['already holds']);
  expect(executor.calls).toEqual([]);
});

test('a Codex url server with a field its CLI cannot set becomes no operation, so the server there stays', () => {
  const built = entryInputsFor(codexAdapter, 'mcpServers', 'web', {
    url: 'https://example.com/mcp',
    http_headers: { 'X-Team': 'platform' },
  });
  expect(built).toEqual({ error: expect.stringContaining('http_headers') });
});

test('a Codex url server declared with a null field is added by its url, as a null is a field left out', () => {
  expect(
    codexAdapter.cli.addMcp('web', { url: 'https://example.com/mcp', http_headers: null }),
  ).toEqual(['mcp', 'add', 'web', '--url', 'https://example.com/mcp']);
});

test('a harness config file that is a link is read through it, and the CLI runs', async () => {
  const dir = home();
  write(dir, 'dotfiles/codex.toml', '[mcp_servers.web]\ncommand = "w"\n');
  mkdirSync(join(dir, '.codex'), { recursive: true });
  symlinkSync(join(dir, 'dotfiles/codex.toml'), join(dir, '.codex/config.toml'));
  const linked: ScriptedProgram = (all) => {
    const data = parse(readFileSync(join(dir, 'dotfiles/codex.toml'), 'utf8')) as Record<
      string,
      any
    >;
    data.mcp_servers.db = { command: all.at(-1) };
    writeFileSync(join(dir, 'dotfiles/codex.toml'), stringify(data));
    return ok;
  };
  const { executor, results } = run(dir, { mise: linked }, [codexMcp({ command: 'db-mcp' })]);
  expect((await results).map((r) => r.status)).toEqual(['completed']);
  expect(executor.calls).toHaveLength(1);
  // The backup holds what the link led to, not the link.
  expect(readFileSync(join(dir, 'backups/home/dotfiles/codex.toml'), 'utf8')).toBe(
    '[mcp_servers.web]\ncommand = "w"\n',
  );
});

test('every file the CLI writes is backed up, a linked one with its content', async () => {
  const dir = home();
  write(dir, '.claude/plugins/known_marketplaces.json', {});
  write(dir, 'dotfiles/settings.json', { theme: 'dark' });
  symlinkSync(join(dir, 'dotfiles/settings.json'), join(dir, '.claude/settings.json'));
  const market = entryOp({
    harness: 'claude',
    section: 'marketplaces',
    key: 'm',
    declared: { source: 'github', repo: 'o/m' },
  });
  const [result] = await run(dir, { claude: claudeCli(dir) }, [market]).results;
  expect(result?.status).toBe('completed');
  expect(read(dir, 'backups/home/.claude/plugins/known_marketplaces.json')).toEqual({});
  expect(read(dir, 'backups/home/dotfiles/settings.json')).toEqual({ theme: 'dark' });
});

test('a remove that fails stops before the add', async () => {
  const dir = home();
  write(dir, '.claude.json', { mcpServers: { db: { command: 'old' } } });
  const refusing: ScriptedProgram = () => ({ code: 1, stdout: '', stderr: 'Error: busy' });
  const { executor, results } = run(dir, { claude: refusing }, [mcp({ command: 'db-mcp' })]);
  expect((await results).map((r) => [r.status, r.detail])).toEqual([
    ['failed', 'claude mcp remove: Error: busy'],
  ]);
  expect(executor.calls.map((c) => c.slice(0, 3))).toEqual([['claude', 'mcp', 'remove']]);
});

test('an add that fails after the remove says the server was removed and where its backup is', async () => {
  const dir = home();
  write(dir, '.claude.json', { mcpServers: { db: { command: 'old' } } });
  const cli = claudeCli(dir);
  const addFails: ScriptedProgram = (args) =>
    args[1] === 'remove' ? cli(args) : { code: 1, stdout: '', stderr: 'Error: invalid' };
  const [result] = await run(dir, { claude: addFails }, [mcp({ command: 'db-mcp' })]).results;
  expect(read(dir, '.claude.json').mcpServers.db).toBeUndefined();
  expect([result?.status, result?.detail]).toEqual([
    'failed',
    'removed MCP server db; backup in ~/backups/home/.claude.json; claude mcp add-json: Error: invalid',
  ]);
});

test('a live secret the CLI prints in an error is not shown', async () => {
  const dir = home();
  const live = 'example-live-token-0001';
  write(dir, '.claude.json', {
    mcpServers: { db: { command: 'old', env: { API_TOKEN: live } } },
  });
  const echoing: ScriptedProgram = () => ({
    code: 1,
    stdout: '',
    stderr: `Error: cannot remove db {"env":{"API_TOKEN":"${live}"}}`,
  });
  const op = mcp({ command: 'new', env: { API_TOKEN: 'example-declared-token' } });
  const [result] = await run(dir, { claude: echoing }, [op]).results;
  expect(result?.status).toBe('failed');
  expect(result?.detail).toContain('cannot remove db');
  expect(result?.detail).not.toContain(live);
});

test('a Claude entry and a Codex entry in one run each read their own harness', async () => {
  const dir = home();
  write(dir, '.codex/config.toml', '[mcp_servers.db]\ncommand = "db-mcp"\n');
  const { executor, results } = run(dir, { claude: claudeCli(dir), mise: codexCli(dir) }, [
    mcp({ command: 'a' }, {}, 'a'),
    codexMcp({ command: 'db-mcp' }),
  ]);
  expect((await results).map((r) => [r.status, r.detail])).toEqual([
    ['completed', expect.stringContaining('added')],
    ['completed', 'already holds'],
  ]);
  expect(executor.calls.map((c) => c[0])).toEqual(['claude']);
});

test('a live secret the CLI prints without its scheme word is not shown', async () => {
  const dir = home();
  const live = 'example-live-token-1234';
  write(dir, '.claude.json', {
    mcpServers: {
      db: {
        type: 'http',
        url: 'https://example.com/mcp',
        headers: { Authorization: `Bearer ${live}` },
      },
    },
  });
  const cli: ScriptedProgram = (args) =>
    args[1] === 'remove' ? ok : { code: 1, stdout: '', stderr: `Error: invalid token ${live}` };
  const results = await run(dir, { claude: cli }, [
    mcp({ type: 'http', url: 'https://example.com/other' }),
  ]).results;
  expect(results[0]?.status).toBe('failed');
  expect(JSON.stringify(results)).not.toContain(live);
});

test('a declared secret the CLI echoes inside JSON, or without its scheme word, is not shown', async () => {
  const echo: ScriptedProgram = (args) => ({
    code: 1,
    stdout: '',
    stderr: `Error: invalid ${args.join(' ')}`,
  });
  const quoted = String.raw`example"pass\word`;
  const inJson = await run(home(), { claude: echo }, [
    mcp({ command: 'x', env: { API_TOKEN: quoted } }),
  ]).results;
  expect(inJson[0]?.status).toBe('failed');
  expect(JSON.stringify(inJson)).not.toContain('pass');
  const bare = 'example-declared-token-0002';
  const bareEcho: ScriptedProgram = () => ({
    code: 1,
    stdout: '',
    stderr: `Error: rejected token ${bare}`,
  });
  const alone = await run(home(), { claude: bareEcho }, [
    mcp({
      type: 'http',
      url: 'https://example.com/mcp',
      headers: { Authorization: `Bearer ${bare}` },
    }),
  ]).results;
  expect(alone[0]?.status).toBe('failed');
  expect(JSON.stringify(alone)).not.toContain(bare);
});

test('a name or a value the CLI would read as an option is an unknown shape, and no program runs', async () => {
  const entry = (inputs: Partial<EntryInputs>): Operation =>
    entryOp({
      harness: 'codex',
      section: 'mcpServers',
      key: 'db',
      declared: { command: 'x' },
      ...inputs,
    });
  for (const op of [
    entry({ key: '--scope=project' }),
    entry({ declared: { url: '--upload-file' } }),
    entry({ declared: { command: 'x', env: { '-x': '1' } } }),
    entry({
      harness: 'claude',
      section: 'marketplaces',
      key: 'm',
      declared: { source: 'github', repo: '--scope' },
    }),
  ]) {
    const { executor, results } = run(home(), { mise: () => ok, claude: () => ok }, [op]);
    const [result] = await results;
    expect(result?.status).toBe('failed');
    expect(result?.detail).toContain('option');
    expect(executor.calls).toEqual([]);
  }
  // After the CLI's own `--`, a command's arguments may begin with a dash, and so may a value.
  const dir = home();
  const fine = run(dir, { mise: codexCli(dir) }, [
    entry({ declared: { command: 'npx', args: ['-y', 'pkg'], env: { OPTS: '-Xmx1g' } } }),
  ]);
  expect((await fine.results).map((r) => r.status)).toEqual(['completed']);
});

test('a ~/ entry the tool stores in full passes its check after apply, and the CLI got ~/ as declared', async () => {
  const dir = home();
  const cli = claudeCli(dir);
  // The tool makes the path absolute before it stores it.
  const storing: ScriptedProgram = (args, ...rest) =>
    cli(
      args.map((a) => a.replaceAll('~/', `${dir}/`)),
      ...rest,
    );
  const op = mcp({ command: '~/bin/db-mcp', args: ['--root', '~/work'] });
  const { executor, results } = run(dir, { claude: storing }, [op]);
  expect((await results).map((r) => r.status)).toEqual(['completed']);
  expect(executor.calls[0]).toContain(
    JSON.stringify({ command: '~/bin/db-mcp', args: ['--root', '~/work'] }),
  );
  expect(read(dir, '.claude.json').mcpServers.db.command).toBe(`${dir}/bin/db-mcp`);
  // The entry is there as the tool stored it, so a second run changes nothing.
  const again = run(dir, { claude: storing }, [op]);
  expect((await again.results).map((r) => [r.status, r.detail])).toEqual([
    ['completed', 'already holds'],
  ]);
  expect(again.executor.calls).toEqual([]);
});

test('a declaration in full matches a live ~/ value, and the other way round', () => {
  const nodeHome = '/home/user';
  const holds = (declared: EntryInputs['declared'], live: unknown) =>
    harnessEntry.check(
      { harness: 'claude', section: 'mcpServers', key: 'db', declared, add: ['x'] },
      { present: true, value: live },
      nodeHome,
    );
  expect(holds({ command: '/home/user/bin/db' }, { command: '~/bin/db' })).toBe(true);
  expect(holds({ command: '~/bin/db' }, { command: '/home/user/bin/db', args: [] })).toBe(true);
  expect(holds({ command: '~/bin/db' }, { command: '/home/other/bin/db' })).toBe(false);
});

// --- drift (ADR-0032) ---------------------------------------------------------------------------

test('harness.entry keeps the declaration with secrets as fingerprints and no CLI arguments, and re-checks the live entry', async () => {
  const dir = home();
  const claude = adapters.find((a) => a.name === 'claude')!;
  const declared = { command: 'srv', env: { API_TOKEN: 'example-secret-value' } };
  const inputs = entryInputsFor(claude, 'mcpServers', 'srv', declared) as EntryInputs;
  const recorded = recordOf(harnessEntry, inputs, { present: true, value: {} });
  expect(recorded).toEqual({
    harness: 'claude',
    section: 'mcpServers',
    key: 'srv',
    declared: { command: 'srv', env: { API_TOKEN: redacted('example-secret-value') } },
  });
  const entry = (token: string) => ({
    mcpServers: { srv: { type: 'stdio', command: 'srv', env: { API_TOKEN: token } } },
  });
  write(dir, '.claude.json', entry('example-secret-value'));
  const executor = scriptedExecutor(dir);
  expect((await recheckOf(harnessEntry, executor, recorded)).outcome).toBe('holds');
  write(dir, '.claude.json', entry('example-other-value'));
  const drifted = await recheckOf(harnessEntry, executor, recorded);
  expect(drifted.outcome).toBe('drifted');
  expect(drifted.detail).not.toContain('example-other-value');
  write(dir, '.claude.json', { mcpServers: {} });
  expect((await recheckOf(harnessEntry, executor, recorded)).outcome).toBe('drifted');
  expect(executor.calls).toEqual([]);
});

test('harness.entry: a secret-named value written as a home path in full holds on re-check (ADR-0039)', async () => {
  const dir = home();
  const claude = adapters.find((a) => a.name === 'claude')!;
  const path = `${dir}/.config/gcloud/creds.json`;
  const declared = { command: 'srv', env: { GOOGLE_APPLICATION_CREDENTIALS: path } };
  const inputs = entryInputsFor(claude, 'mcpServers', 'srv', declared) as EntryInputs;
  write(dir, '.claude.json', {
    mcpServers: {
      srv: { type: 'stdio', command: 'srv', env: { GOOGLE_APPLICATION_CREDENTIALS: path } },
    },
  });
  const executor = scriptedExecutor(dir);
  const recorded = recordOf(harnessEntry, inputs, { present: true, value: {} }, dir);
  expect((await recheckOf(harnessEntry, executor, recorded)).outcome).toBe('holds');
});
