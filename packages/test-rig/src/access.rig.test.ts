import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';

import { rigBuilds, rigTarget } from '@handspike/hub/src/ssh/rig.js';
import type { RigBuilds } from '@handspike/hub/src/ssh/rig.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, onTestFinished, test } from 'vite-plus/test';
import { z } from 'zod';

import { status } from './index.js';
import type { Machine } from './index.js';
import {
  gatewayOf,
  guestOf,
  hubMain,
  hubServing,
  relayTo,
  runOnMac,
  shellWord,
} from './shipped.js';
import type { Guest, OnEnd } from './shipped.js';

// Run alone on a fresh disposable pair. Only the operator fixture uses the rig's password.
// Every device login opens a new connection and offers its one local identity.
const onEnd: OnEnd = (stop) => {
  onTestFinished(stop);
};
const folder = 'handspike-access';
const account = 'hsextra';
const administrator = 'hsrecovery';
const rule = '/etc/sudoers.d/hsrecovery';

async function identity(scratch: string, device: string) {
  const file = join(scratch, device);
  const made = await runOnMac([
    'ssh-keygen',
    '-q',
    '-t',
    'ed25519',
    '-C',
    device,
    '-N',
    '',
    '-f',
    file,
  ]);
  expect(made.code).toBe(0);
  return { file, public: { device, key: readFileSync(`${file}.pub`, 'utf8').trim() } };
}

type Identity = Awaited<ReturnType<typeof identity>>;

async function login(machine: Machine, known: string, key: Identity, admin = false) {
  const result = await runOnMac([
    'ssh',
    '-F',
    'none',
    '-T',
    '-o',
    'ControlPath=none',
    '-o',
    'BatchMode=yes',
    '-o',
    'PreferredAuthentications=publickey',
    '-o',
    'IdentitiesOnly=yes',
    '-o',
    'IdentityAgent=none',
    '-o',
    `UserKnownHostsFile="${known}"`,
    '-o',
    'GlobalKnownHostsFile=none',
    '-o',
    'StrictHostKeyChecking=yes',
    '-o',
    'UpdateHostKeys=no',
    '-o',
    'ConnectTimeout=5',
    '-i',
    key.file,
    '-l',
    admin ? administrator : account,
    '-p',
    String(machine.port),
    '--',
    machine.address,
    admin ? 'sudo -k -n -u root -H -- /usr/bin/id -u' : '/usr/bin/id -un',
  ]);
  if (result.code === 255 && result.stderr.includes('Permission denied')) {
    return false;
  }
  expect(result.code, result.stderr).toBe(0);
  expect(result.stdout.trim()).toBe(admin ? '0' : account);
  return true;
}

// Close only the Hub's SSH path to this guest. Direct test logins still show the actual result.
// macOS can refuse Bun a connection to a guest and still let its own programs through, so nc dials.
async function sshRelay(machine: Machine) {
  let available = true;
  const server = createServer((client) => {
    if (!available) {
      client.destroy();
      return;
    }
    const remote = spawn('/usr/bin/nc', [machine.address, String(machine.port)], {
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    const close = () => {
      client.destroy();
      remote.kill();
    };
    client.on('error', close).on('close', close);
    remote.on('error', close).on('close', close);
    remote.stdin.on('error', close);
    client.pipe(remote.stdin);
    remote.stdout.pipe(client);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  onEnd(() => {
    server.close();
  });
  const bound = server.address();
  if (!bound || typeof bound === 'string') {
    throw new Error('The guest SSH relay did not start.');
  }
  return {
    address: '127.0.0.1',
    port: bound.port,
    reach: (on: boolean) => {
      available = on;
    },
  };
}

async function root(guest: Guest, machine: Machine, script: string) {
  const password = (await Bun.file(machine.passwordFile).text()).trim();
  const ran = await guest.run(
    `sudo -k -S -p '' /bin/sh -c ${shellWord(`set -eu; PATH=/usr/bin:/bin:/usr/sbin:/sbin; ${script}`)}`,
    new Blob([`${password}\n`]),
    false,
  );
  expect(ran.code, ran.stderr).toBe(0);
  return ran.stdout;
}

const allowSudo = `umask 077
printf '%s\\n' 'hsrecovery ALL=(ALL:ALL) NOPASSWD: ALL' > /etc/sudoers.d/hsrecovery.new
chmod 440 /etc/sudoers.d/hsrecovery.new
visudo -cqf /etc/sudoers.d/hsrecovery.new
mv /etc/sudoers.d/hsrecovery.new /etc/sudoers.d/hsrecovery`;

const macAdmin = `record=/Users/hsrecovery
uid=401
while dscl . -list /Users UniqueID | awk '{print $NF}' | grep -qx "$uid"; do uid=$((uid+1)); done
dscl . -create "$record"
dscl . -create "$record" UniqueID "$uid"
dscl . -create "$record" PrimaryGroupID 20
dscl . -create "$record" UserShell /bin/sh
dscl . -create "$record" NFSHomeDirectory "$record"
dscl . -create "$record" IsHidden 1
dscl . -create "$record" Password '*'
mkdir -m 700 "$record"
chown hsrecovery "$record"
if dscl . -read /Groups/com.apple.access_ssh RecordName >/dev/null 2>&1; then
  dseditgroup -o edit -a hsrecovery -t user com.apple.access_ssh
fi`;

const cleanMac = `dseditgroup -o edit -d hsrecovery -t user com.apple.access_ssh 2>/dev/null || true
dseditgroup -o edit -d hsextra -t user com.apple.access_ssh 2>/dev/null || true
dscl . -delete /Users/hsrecovery 2>/dev/null || true
dscl . -delete /Users/hsextra 2>/dev/null || true
if [ -d /Users/hsrecovery ]; then rm -r /Users/hsrecovery; fi
if [ -d /Users/hsextra ]; then rm -r /Users/hsextra; fi`;

async function prepare(
  machine: Machine,
  known: string,
  admin: Identity,
  builds: RigBuilds,
  origin: string,
  database: string,
  fleet: string,
) {
  const guest = guestOf(machine, known, folder, onEnd);
  expect((await guest.reset()).code).toBe(0);
  onEnd(async () => {
    await guest.remove();
  });
  const run = async (script: string) => root(guest, machine, script);
  const homes = machine.kind === 'linux' ? '/home' : '/Users';
  const keys = `${homes}/hsextra/.ssh/authorized_keys`;
  const adminKeys = `${homes}/hsrecovery/.ssh/authorized_keys`;
  await run(`! id hsrecovery >/dev/null 2>&1 || exit 41
! id hsextra >/dev/null 2>&1 || exit 42
test ! -e ${rule} && test ! -e ${homes}/hsrecovery && test ! -e ${homes}/hsextra`);
  onEnd(async () => {
    await run(`if [ -f /etc/sudoers.d/hsrecovery ]; then rm /etc/sudoers.d/hsrecovery; fi
${machine.kind === 'linux' ? 'userdel --remove --force hsrecovery || true; userdel --remove --force hsextra || true' : cleanMac}`);
  });
  await run(`${machine.kind === 'linux' ? 'useradd --create-home --user-group --shell /bin/sh hsrecovery' : macAdmin}
mkdir -m 700 ${homes}/hsrecovery/.ssh
printf '%s\\n' ${shellWord(admin.public.key)} > ${adminKeys}
chown -R hsrecovery ${homes}/hsrecovery/.ssh
chmod 600 ${adminKeys}
${allowSudo}`);
  const adminWorks = async () => login(machine, known, admin, true);
  expect(await adminWorks()).toBe(true);
  const access = async () =>
    run(
      `id user; id hsrecovery; cksum ${rule} ${adminKeys} /etc/sudoers /etc/ssh/sshd_config
if [ -f "${homes}/user/.ssh/authorized_keys" ]; then cksum "${homes}/user/.ssh/authorized_keys"; fi
! id hsextra >/dev/null 2>&1`,
    );
  const before = await access();

  const node = `access-${machine.kind}`;
  const built = await builds.build(rigTarget(machine));
  expect(
    (
      await guest.run(
        'umask 077; mkdir home && cat > handspike-agent && chmod 700 handspike-agent',
        Bun.file(built),
      )
    ).code,
  ).toBe(0);
  const cli = await builds.build(rigTarget(machine), 'cli');
  expect(
    (await guest.run('umask 077; cat > handspike && chmod 700 handspike', Bun.file(cli))).code,
  ).toBe(0);
  const pair = `HOME="$PWD/home" ./handspike-agent pair --no-wait --node ${node} --hub ${origin} --state "$PWD/state"`;
  const asked = await guest.run(pair);
  expect(asked.code).toBe(0);
  const pending = z
    .object({ code: z.string(), state: z.literal('pending') })
    .parse(JSON.parse(asked.stdout));
  const approved = await runOnMac([
    'bun',
    hubMain,
    'node',
    'approve',
    node,
    '--code',
    pending.code,
    '--database',
    database,
  ]);
  expect(approved.code).toBe(0);
  const finished = await guest.run(pair);
  expect(finished.code).toBe(0);
  expect(JSON.parse(finished.stdout)).toMatchObject({ node, state: 'paired' });
  expect(await access()).toBe(before);
  expect(await adminWorks()).toBe(true);
  const agent = guest.leave(
    'HOME="$PWD/home" exec ./handspike-agent serve --listen 127.0.0.1:0 --state "$PWD/state" --check-in-interval 900',
  );
  await expect
    .poll(
      async () => {
        const list = await runOnMac([
          'bun',
          hubMain,
          'node',
          'list',
          '--database',
          database,
          '--fleet',
          fleet,
        ]);
        const rows = z
          .array(z.object({ node: z.string(), state: z.string() }))
          .parse(JSON.parse(list.stdout));
        return rows.find((row) => row.node === node)?.state;
      },
      { interval: 300, timeout: 30_000 },
    )
    .toBe('ready');
  expect(await agent.stop()).toBe(143);
  expect(await access()).toBe(before);
  const relay = await sshRelay(machine);
  return {
    adminWorks,
    keyWorks: async (device: Identity) => login(machine, known, device),
    keys,
    relay,
    run,
    server: {
      node,
      ssh: {
        address: relay.address,
        administrator,
        agent_state: `~/${folder}/state`,
        host_keys: machine.hostKeys,
        managed_account: machine.user,
        port: relay.port,
      },
    },
  };
}

const answer = z.object({
  servers: z.array(
    z.object({
      detail: z.string(),
      node: z.string(),
      plan: z
        .object({
          add: z.array(z.unknown()),
          create: z.boolean(),
          digest: z.string(),
          lastKey: z.boolean(),
          remove: z.array(z.unknown()),
          warning: z.string().nullable(),
        })
        .optional(),
      revoked: z.array(z.string()).optional(),
      run: z.string().nullable().optional(),
      status: z.string(),
    }),
  ),
});

test.runIf(process.env.HANDSPIKE_RIG === '1')(
  'pairing, explicit access and recovery with independent device keys across Debian and macOS',
  async () => {
    const rig = await status({ stateDir: process.env.HANDSPIKE_RIG_STATE ?? '.scratch/test-rig' });
    const linux = rig?.machines.find(({ kind }) => kind === 'linux');
    const mac = rig?.machines.find(({ kind }) => kind === 'macos');
    if (!rig || !linux || !mac) {
      throw new Error('Start a fresh disposable Debian and macOS rig first.');
    }
    const scratch = makeScratchDirectory('a');
    const database = join(scratch, 'hub.db');
    const fleet = join(scratch, 'checkout');
    mkdirSync(join(fleet, 'fleet', 'hosts'), { recursive: true });
    const builds = rigBuilds();
    onEnd(builds.remove);
    const address = gatewayOf(linux);
    expect(gatewayOf(mac)).toBe(address);
    const serving = hubServing(database, address, onEnd);
    await serving.start(['bun', hubMain]);
    const { origin } = await relayTo(address, serving.port, onEnd);
    const admin = await identity(scratch, 'operator');
    const desk = await identity(scratch, 'desk');
    const mobile = await identity(scratch, 'mobile');
    const local = await identity(scratch, 'local');
    const debian = await prepare(linux, rig.knownHostsFile, admin, builds, origin, database, fleet);
    const macos = await prepare(mac, rig.knownHostsFile, admin, builds, origin, database, fleet);
    const guests = [debian, macos];
    const each = async (check: (guest: typeof debian) => Promise<void>) =>
      Promise.all(guests.map(check));

    const recipe = join(scratch, 'server.json');
    type Key = Identity['public'] & { revoke?: boolean };
    const declare = (keys: Key[], create = false, mode = 'additive') =>
      writeFileSync(
        recipe,
        JSON.stringify({
          account,
          create,
          keys,
          mode,
          pattern: 'server',
          servers: guests.map(({ server }) => server),
        }),
      );
    type Results = z.infer<typeof answer>['servers'];
    async function access(reviewed?: Results, last = false, failure = false) {
      const args = reviewed?.flatMap(({ plan }) => ['--approve', plan!.digest]) ?? [];
      const result = await runOnMac([
        'bun',
        hubMain,
        'node',
        'access',
        '--database',
        database,
        '--builds',
        builds.folder(),
        '--recipe',
        recipe,
        '--identity-file',
        admin.file,
        ...args,
        ...(last ? ['--approve-last-key'] : []),
      ]);
      expect(result.code === 0, `${result.stderr}\n${result.stdout}`).toBe(!failure);
      const { servers } = answer.parse(JSON.parse(result.stdout));
      expect(servers.map(({ node }) => node)).toEqual(['access-linux', 'access-macos']);
      if (reviewed && !failure) {
        for (const row of servers) {
          expect(row.status, row.detail).toBe('confirmed');
        }
      }
      return servers;
    }

    declare([desk.public, mobile.public]);
    for (const row of await access()) {
      expect(row.status, row.detail).toBe('held');
      expect(row.detail).toMatch(/hsextra.*missing/u);
    }
    await each(async ({ run }) => {
      await run('! id hsextra >/dev/null 2>&1');
    });
    declare([desk.public, mobile.public], true);
    const creation = await access();
    for (const row of creation) {
      expect(row.plan?.create, row.detail).toBe(true);
      expect(row.plan?.add).toHaveLength(2);
    }
    await access(creation);
    const repeat = await access();
    for (const row of repeat) {
      expect(row.plan).toMatchObject({ add: [], create: false, remove: [] });
    }
    for (const row of await access(repeat)) {
      expect(row.run).toBeNull();
    }
    await each(async ({ run, keys, keyWorks, adminWorks }) => {
      expect(await adminWorks()).toBe(true);
      expect(await keyWorks(desk)).toBe(true);
      expect(await keyWorks(mobile)).toBe(true);
      await run(`printf '%s\\n' ${shellWord(local.public.key)} >> ${keys}`);
      expect(await keyWorks(local)).toBe(true);
    });

    declare([mobile.public]);
    const omission = await access();
    for (const row of omission) {
      expect(row.plan?.remove).toEqual([]);
    }
    await access(omission);
    await each(async ({ keyWorks }) => {
      expect(await keyWorks(desk)).toBe(true);
      expect(await keyWorks(local)).toBe(true);
    });

    declare([{ ...desk.public, revoke: true }]);
    const revoke = await access();
    debian.relay.reach(false);
    const partial = await access(revoke, false, true);
    expect(partial[0]).toMatchObject({ status: 'unconfirmed' });
    expect(partial[0]?.revoked).toBeUndefined();
    expect(partial[1]).toMatchObject({ revoked: ['desk'], status: 'confirmed' });
    expect(await debian.keyWorks(desk)).toBe(true);
    debian.relay.reach(true);
    const revoked = await access(await access());
    for (const row of revoked) {
      expect(row.revoked).toEqual(['desk']);
    }
    await each(async ({ keyWorks }) => {
      expect(await keyWorks(desk)).toBe(false);
      expect(await keyWorks(mobile)).toBe(true);
      expect(await keyWorks(local)).toBe(true);
    });

    declare([mobile.public], false, 'exact');
    const exact = await access();
    for (const row of exact) {
      expect(row.plan?.remove).toHaveLength(1);
    }
    await access(exact);
    await each(async ({ keyWorks, keys, run }) => {
      expect(await keyWorks(local)).toBe(false);
      expect(await keyWorks(mobile)).toBe(true);
      await run(`printf '%s\\n' ${shellWord(local.public.key)} >> ${keys}`);
    });

    // The operator removes the other key after reviewing a non-last revocation.
    declare([{ ...mobile.public, revoke: true }]);
    const stale = await access();
    for (const row of stale) {
      expect(row.plan?.lastKey).toBe(false);
    }
    await each(async ({ keys, run }) => {
      await run(`printf '%s\\n' ${shellWord(mobile.public.key)} > ${keys}`);
    });
    const changed = await access(stale, true, true);
    for (const row of changed) {
      expect(row).toMatchObject({ plan: { lastKey: true }, status: 'unconfirmed' });
    }
    declare([], false, 'exact');
    const last = await access();
    for (const row of last) {
      expect(row.plan?.warning).toMatch(/last authorized key/u);
    }
    await access(last, false, true);
    await each(async ({ keyWorks, run }) => {
      expect(await keyWorks(mobile)).toBe(true);
      await run('rm /etc/sudoers.d/hsrecovery');
    });
    for (const row of await access(last, true, true)) {
      expect(row.status).toBe('unconfirmed');
    }
    await each(async ({ keyWorks, run }) => {
      expect(await keyWorks(mobile)).toBe(true);
      await run(allowSudo);
    });
    await access(await access(), true);
    await each(async ({ keyWorks, adminWorks, keys, run }) => {
      expect(await keyWorks(mobile)).toBe(false);
      expect(await adminWorks()).toBe(true);
      await run(`test ! -s ${keys}`);
    });
  },
  30 * 60 * 1000,
);
