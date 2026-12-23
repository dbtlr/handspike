import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

import { credentialHash } from '@handspike/api/credential.js';
import { nodeIdentitySchema } from '@handspike/api/identity.js';
import { scriptedExecutor } from '@handspike/engine/executor/scripted.js';
import {
  ok,
  fails,
  fileTools,
  rootedExecutor,
} from '@handspike/engine/formulas/adoption/fixtures.js';
import { pairingProof } from '@handspike/engine/formulas/adoption/pairing.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { onTestFinished } from 'vite-plus/test';

import { hubKey } from '../adoption/hub-key.js';
import { openDatabase } from '../database/open.js';
import { pairForTest } from '../database/pairing-fixture.js';
import { rigHost } from '../ssh/rig.js';
import { hubBuilds } from '../update/builds.js';
import type { AdministratorContext } from './administrator.js';

export async function accessFixture() {
  const scratch = makeScratchDirectory('access');
  const host = rigHost(scratch);
  const database = openDatabase(join(scratch, 'hub.db'));
  onTestFinished(() => database.close());
  const node = nodeIdentitySchema.parse('node-a');
  const pair = () => pairForTest(database, node, new Date().toISOString());
  let credentials = pair();
  const replacePairing = () => {
    credentials = pair();
  };
  const ssh = {
    address: 'node-a.example.com',
    administrator: 'operator',
    agent_state: '~/state',
    host_keys: [
      (await hubKey(host, join(scratch, 'server'))).publicKey.split(' ').slice(0, 2).join(' '),
    ],
    managed_account: 'user',
    port: 22,
  };
  const identity = await hubKey(host, join(scratch, 'admin'));
  const world = {
    closed: 0,
    folders: [] as string[],
    mac: false,
    matches: true,
    onLogin: (_number: number) => {},
    opened: 0,
    rejectLogin: -1,
    remoteLoginGroup: false,
    sudo: true,
  };
  const home = (account: string) => join(scratch, 'home', account);
  const login = (account: string, uid: number) => {
    mkdirSync(home(account), { recursive: true });
    return scriptedExecutor(home(account), {
      '/bin/mkdir': fileTools((path) => path).mkdir!,
      '/bin/test': () => ok(),
      '/usr/bin/id': (args) => ok(args[0] === '-un' ? account : String(uid)),
      '/usr/bin/stat': () => ok(account),
      '/usr/bin/sudo': () => (world.sudo ? ok('0') : fails(1)),
    });
  };
  const root = rootedExecutor(
    scratch,
    {
      '/usr/bin/id': () => ok('0'),
      ...fileTools((path) => join(scratch, path)),
      dscl: (args) =>
        world.remoteLoginGroup && args[2] === '/Groups/com.apple.access_ssh'
          ? ok('RecordName: com.apple.access_ssh')
          : fails(1, 'eDSRecordNotFound'),
      getent: () =>
        existsSync(home('extra')) ? ok('extra:x:503:503::/home/extra:/bin/sh') : fails(2),
      ls: () => ok('directory'),
      stat: (args) => ok(args.at(-1) === '/home/extra' ? 'extra' : 'root'),
      useradd: () => {
        mkdirSync(home('extra'));
        return ok();
      },
    },
    join(scratch, 'root'),
  );
  const managed = {
    ...login('user', 501),
    pairingProof: async (_state: string, challenge: string) =>
      world.matches
        ? pairingProof(challenge, node, {
            agentCredentialSha256: credentialHash(credentials.agentCredential),
            hubCredentialSha256: credentials.hubCredentialSha256,
          })
        : null,
  };
  const context: AdministratorContext = {
    builds: hubBuilds(join(scratch, 'builds'), '1.0.0'),
    connect: async (_machine, _login, options) => {
      world.opened += 1;
      world.onLogin(world.opened);
      if (world.rejectLogin === world.opened) {
        throw new Error('Login refused.');
      }
      world.folders.push(options.folder);
      return {
        close: async () => {
          world.closed += 1;
        },
        copy: options.copy ?? 'root',
        executor: async (as) => {
          if (as === 'root') {
            return root;
          }
          if (as === 'login') {
            return login('operator', 502);
          }
          if (as.account === 'user') {
            return managed;
          }
          if (as.account === 'extra' && existsSync(home('extra'))) {
            return login('extra', 503);
          }
          throw new Error('Unexpected account.');
        },
        installed: '/fixture/agent',
        target: world.mac ? 'darwin-arm64' : 'linux-arm64',
      };
    },
    connectionsFolder: join(scratch, 'ssh', 'c'),
    database,
    keyFile: identity.keyFile,
    knownHostsFile: join(scratch, 'ssh', 'known_hosts'),
    signal: new AbortController().signal,
    version: '1.0.0',
  };
  return { context, home, host, node, replacePairing, root, ssh, world };
}
