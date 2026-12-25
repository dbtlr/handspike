import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { nodeIdentitySchema } from '@handspike/api/identity.js';
import { planAnswerSchema, runRecordSchema } from '@handspike/api/requests.js';
import { accessRoute } from '@handspike/hub/src/database/access-routes.js';
import { networkHold } from '@handspike/hub/src/database/network-hold.js';
import { openDatabase } from '@handspike/hub/src/database/open.js';
import { runStore } from '@handspike/hub/src/database/runs.js';
import { sshRoutes } from '@handspike/hub/src/database/ssh-routes.js';
import { rigBuilds, rigTarget } from '@handspike/hub/src/ssh/rig.js';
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
import type { CommandResult, Guest, OnEnd } from './shipped.js';

const node = nodeIdentitySchema.parse('node-a');
const wait = { interval: 1500, timeout: 120000 };
const folder = 'handspike-network';

function success(result: CommandResult) {
  expect(result.code, result.stderr).toBe(0);
  return result.stdout;
}

// The operator supplies a private path through either of two TCP relays on the
// rig network. Only the guest's loopback can reach this forwarder. The script
// changes the path for new sockets. "down" also breaks every established socket.
// No TLS termination, Agent credential or SSH login is involved in forwarding.
const forwarder = String.raw`
use strict;
use warnings;
use IO::Socket::INET;
use IO::Select;
my ($gateway,$one,$two)=@ARGV;
my $listener=IO::Socket::INET->new(LocalAddr=>'127.0.0.1',LocalPort=>0,Listen=>32,Proto=>'tcp') or die $!;
open(my $out,'>','port') or die $!;
print $out $listener->sockport;
close $out;
sub route {
  open(my $in,'<','home/route') or return '';
  my $value=<$in> // '';
  chomp $value;
  return $value;
}
$SIG{CHLD}='IGNORE';
$SIG{PIPE}='IGNORE';
my $parent=$$;
while(my $client=$listener->accept){
  my $pid=fork();
  die $! unless defined $pid;
  if ($pid){ close $client; next }
  close $listener;
  my $port=route();
  exit unless $port eq $one || $port eq $two;
  my $remote=IO::Socket::INET->new(PeerAddr=>$gateway,PeerPort=>$port,Proto=>'tcp',Timeout=>5) or exit;
  my $watch=IO::Select->new($client,$remote);
  while(getppid() == $parent && route() ne 'down'){
    for my $from ($watch->can_read(0.15)){
      exit if route() eq 'down';
      my $to=fileno($from)==fileno($remote) ? $client : $remote;
      my $n=sysread($from,my $data,65536);
      exit unless $n;
      my $done=0;
      while($done<$n){
        my $sent=syswrite($to,$data,$n-$done,$done);
        exit unless $sent;
        $done+=$sent;
      }
    }
  }
  exit;
}
`;

// One empty Debian package in a guest-local file repository. Exclude all other
// sources so an eligible update does not depend on outside network access.
const aptSetup = `set -e
test ! -e /var/local/handspike-network
test ! -e /etc/apt/apt.conf.d/99handspike-network
test ! -e /etc/sudoers.d/handspike-network
test ! -e /etc/sudoers.d/hsnetadmin
! id hsnetadmin >/dev/null 2>&1 || exit 1
! id hsnetextra >/dev/null 2>&1 || exit 1
! dpkg-query -W handspike-network-example >/dev/null 2>&1 || exit 1
systemctl stop apt-daily.timer apt-daily-upgrade.timer
# A oneshot unit reads "activating" while it works, never "active".
for unit in apt-daily.service apt-daily-upgrade.service; do
  while systemctl is-active "$unit" | grep -qE "^(active|activating)$"; do sleep 1; done
done
mkdir /var/local/handspike-network
cd /var/local/handspike-network
mkdir -p pkg/DEBIAN
for version in 18.1 18.2 18.3 18.4; do
  cat >pkg/DEBIAN/control <<END
Package: handspike-network-example
Version: $version
Architecture: all
Maintainer: Example <test@example.com>
Description: Empty disposable package
END
  dpkg-deb --build pkg "$version.deb"
  {
    cat pkg/DEBIAN/control
    echo "Filename: ./$version.deb"
    echo "Size: $(stat -c %s "$version.deb")"
    echo "SHA256: $(sha256sum "$version.deb" | cut -d' ' -f1)"
    echo
  } > "$version.index"
done
cp 18.1.index Packages
echo 'deb [trusted=yes] file:/var/local/handspike-network ./' > local.list
echo 'Dir::Etc::sourcelist "/var/local/handspike-network/local.list";
Dir::Etc::sourceparts "-";' > /etc/apt/apt.conf.d/99handspike-network
apt-get update --error-on=any
apt-get -y install handspike-network-example=18.1
echo 'user ALL=(root) NOPASSWD:SETENV: /usr/bin/apt-get' > /etc/sudoers.d/handspike-network
chmod 440 /etc/sudoers.d/handspike-network
visudo -cqf /etc/sudoers.d/handspike-network`;

function operator(guest: Guest, machine: Machine) {
  return async (script: string) =>
    success(
      await guest.run(
        `sudo -k -S -p '' /bin/sh -ec ${shellWord(script)}`,
        Bun.file(machine.passwordFile),
        false,
      ),
    );
}

async function key(scratch: string, name: string) {
  const file = join(scratch, name);
  success(await runOnMac(['ssh-keygen', '-q', '-t', 'ed25519', '-C', name, '-N', '', '-f', file]));
  return { file, publicKey: readFileSync(`${file}.pub`, 'utf8').trim() };
}

type HubCommand = (...args: string[]) => Promise<CommandResult>;

// The separate SSH proof uses a new administrator on the disposable Debian
// guest. Only the rig operator changes the administrator's access.
async function approveAccess(
  machine: Machine,
  root: ReturnType<typeof operator>,
  scratch: string,
  builds: string,
  hub: HubCommand,
) {
  const admin = await key(scratch, 'administrator');
  const device = await key(scratch, 'device');
  await root(`! id hsnetadmin >/dev/null 2>&1 || exit 1
 ! id hsnetextra >/dev/null 2>&1 || exit 1
 test ! -e /etc/sudoers.d/hsnetadmin
 useradd --create-home --user-group --shell /bin/sh hsnetadmin
 mkdir -m 700 /home/hsnetadmin/.ssh
 echo ${shellWord(admin.publicKey)} >/home/hsnetadmin/.ssh/authorized_keys
 chmod 600 /home/hsnetadmin/.ssh/authorized_keys
 chown -R hsnetadmin /home/hsnetadmin/.ssh
 echo 'hsnetadmin ALL=(ALL:ALL) NOPASSWD: ALL' > /etc/sudoers.d/hsnetadmin
 chmod 440 /etc/sudoers.d/hsnetadmin
 visudo -cqf /etc/sudoers.d/hsnetadmin`);
  const recipe = join(scratch, 'access.json');
  writeFileSync(
    recipe,
    JSON.stringify({
      account: 'hsnetextra',
      create: true,
      keys: [{ device: 'desk', key: device.publicKey }],
      mode: 'additive',
      pattern: 'server',
      servers: [
        {
          node,
          ssh: {
            address: machine.address,
            administrator: 'hsnetadmin',
            agent_state: `~/${folder}/state`,
            host_keys: machine.hostKeys,
            managed_account: machine.user,
            port: machine.port,
          },
        },
      ],
    }),
  );
  const args = ['access', '--identity-file', admin.file, '--recipe', recipe, '--builds', builds];
  const preview = z
    .object({ servers: z.array(z.object({ plan: z.object({ digest: z.string() }) })) })
    .parse(JSON.parse(success(await hub(...args))));
  const result = JSON.parse(
    success(await hub(...args, '--approve', preview.servers[0]!.plan.digest)),
  );
  expect(result.servers[0].status).toBe('confirmed');
  return ['--identity-file', admin.file];
}

const route = (port: string) => ({
  apply: `printf '%s\\n' '${port}' > "$HOME/route.next" && mv "$HOME/route.next" "$HOME/route"`,
  changesNetwork: true,
  check: `test "$(cat "$HOME/route")" = '${port}' || exit 2`,
});
const marker = (name: string) => ({
  apply: `touch "$HOME/${name}"`,
  check: `test -f "$HOME/${name}"`,
});

for (const kind of ['linux', 'macos'] as const) {
  test.runIf(process.env.HANDSPIKE_RIG === '1')(
    `network recovery over a private encrypted path on ${kind}`,
    async () => {
      const rig = await status({
        stateDir: process.env.HANDSPIKE_RIG_STATE ?? '.scratch/test-rig',
      });
      const machine = rig?.machines.find((m) => m.kind === kind);
      if (!rig || !machine) {
        throw new Error(`Start the disposable ${kind} guest first.`);
      }
      const scratch = makeScratchDirectory('n');
      const database = join(scratch, 'hub.db');
      const checkout = join(scratch, 'fleet');
      const base = join(checkout, 'layers', 'base');
      const hosts = join(checkout, 'fleet', 'hosts');
      mkdirSync(hosts, { recursive: true });
      mkdirSync(base, { recursive: true });
      const linux = kind === 'linux';
      writeFileSync(
        join(hosts, 'node-a.yaml'),
        `name: node-a\nos: ${linux ? 'debian' : 'darwin'}\ngrants: [apply]\ncheckInInterval: 10\npackageUpdateInterval: 15\n`,
      );
      writeFileSync(
        join(base, 'packages.yaml'),
        linux
          ? 'inventory: false\napt: {elevation: user}\nitems: [{manager: apt, name: handspike-network-example, version: ">=18 <19", autoUpdate: true}]\n'
          : 'inventory: false\nitems: []\n',
      );
      const jobs = join(base, 'jobs.yaml');
      writeFileSync(
        jobs,
        JSON.stringify({
          tick: {
            args: ['+%s'],
            availability: 'unattended',
            command: '/bin/date',
            log: '~/tick.log',
            schedule: { everyMinutes: 1 },
          },
        }),
      );
      const declare = (steps: object) =>
        writeFileSync(
          join(base, 'scripts.yaml'),
          JSON.stringify({ ordinary: marker('ordinary'), ...steps }),
        );
      const ends: (() => Promise<void> | void)[] = [];
      const onEnd: OnEnd = (stop) => {
        ends.push(stop);
      };
      const guest = guestOf(machine, rig.knownHostsFile, folder, onEnd);
      const root = operator(guest, machine);
      const builds = rigBuilds();
      onEnd(builds.remove);
      const hub: HubCommand = (...args) =>
        runOnMac(['bun', hubMain, 'node', ...args, '--database', database]);
      const cli = (args: string) => guest.run(`HOME="$PWD/home" ./handspike ${args} --format json`);
      const plan = async (...extra: string[]) => {
        const response = planAnswerSchema.parse(
          JSON.parse(success(await hub('plan', node, '--fleet', checkout, ...extra))),
        );
        if (response.outcome !== 'planned') {
          throw new Error('The Node has not yet reported.');
        }
        return response;
      };
      const inspect = () => {
        const db = openDatabase(database);
        try {
          return {
            access: accessRoute(db, node),
            adoption: sshRoutes(db).get(node),
            hold: networkHold(db, node),
            opened: db
              .query<{ count: number }, []>(
                'SELECT COUNT(*) AS count FROM agent_connection WHERE ready_at IS NOT NULL',
              )
              .get()!.count,
            runs: runStore(db).list(node),
          };
        } finally {
          db.close();
        }
      };
      const live = async () =>
        expect.poll(async () => (await hub('inventory', node, '--refresh')).code, wait).toBe(0);
      const version = async () =>
        success(await guest.run('dpkg-query -W handspike-network-example | cut -f2')).trim();
      const publish = async (release: string) =>
        root(
          `cd /var/local/handspike-network && cat ${release}.index >>Packages && apt-get update --error-on=any`,
        );
      const startAgent = () =>
        guest.leave(
          'exec env HOME="$PWD/home" ./handspike-agent serve --state "$PWD/state" --listen 127.0.0.1:0 --check-in-interval 10',
        );
      const ready = async () =>
        expect
          .poll(async () => {
            const { plan: current } = await plan();
            return { held: current.held, recovery: current.recovery, run: current.run };
          }, wait)
          .toEqual({ held: [], recovery: undefined, run: [] });
      // Register teardown separately so a cleanup error never hides the failed assertion.
      onTestFinished(async () => {
        const failures: unknown[] = [];
        for (const end of ends.toReversed()) {
          try {
            // oxlint-disable-next-line eslint/no-await-in-loop -- stop guest processes before their dependencies.
            await end();
          } catch (error) {
            failures.push(error);
          }
        }
        if (failures.length) {
          throw new AggregateError(failures, 'Network proof cleanup failed');
        }
      });
      success(await guest.reset());
      onEnd(async () => {
        success(await guest.remove());
      });
      if (linux) {
        await root(aptSetup);
        onEnd(async () => {
          await root(`if test -f /etc/sudoers.d/hsnetadmin; then rm /etc/sudoers.d/hsnetadmin; fi
              if id hsnetadmin >/dev/null 2>&1; then
                loginctl terminate-user hsnetadmin 2>/dev/null || true
                for attempt in $(seq 1 20); do
                  pgrep -u hsnetadmin >/dev/null || break
                  sleep 1
                done
                userdel --remove hsnetadmin
              fi
              if id hsnetextra >/dev/null 2>&1; then
                loginctl terminate-user hsnetextra 2>/dev/null || true
                for attempt in $(seq 1 20); do
                  pgrep -u hsnetextra >/dev/null || break
                  sleep 1
                done
                userdel --remove hsnetextra
              fi
              rm /etc/sudoers.d/handspike-network
              if test -d /usr/local/libexec/handspike; then rm -r /usr/local/libexec/handspike; fi
              apt-get -y purge handspike-network-example
              rm /etc/apt/apt.conf.d/99handspike-network
              rm -r /var/local/handspike-network
              systemctl start apt-daily.timer apt-daily-upgrade.timer`);
        });
      }
      const gateway = gatewayOf(machine);
      const serving = hubServing(database, '127.0.0.1', onEnd);
      const serve = () =>
        serving.start(['bun', hubMain], ['--fleet', checkout, '--builds', builds.folder()]);
      let service = await serve();
      const first = await relayTo(gateway, serving.port, onEnd);
      const second = await relayTo(gateway, serving.port, onEnd);
      const one = new URL(first.origin).port;
      const two = new URL(second.origin).port;
      const target = rigTarget(machine);
      success(
        await guest.run(
          'umask 077; mkdir home && cat >handspike-agent && chmod 700 handspike-agent',
          Bun.file(await builds.build(target)),
        ),
      );
      success(
        await guest.run(
          'umask 077; cat >handspike && chmod 700 handspike',
          Bun.file(await builds.build(target, 'cli')),
        ),
      );
      success(await guest.run(`echo ${one} >home/route && cat >forward.pl`, new Blob([forwarder])));
      guest.leave(`exec /usr/bin/perl forward.pl ${shellWord(gateway)} ${one} ${two}`);
      await expect.poll(async () => (await guest.run('cat port')).stdout, wait).toMatch(/^\d+$/u);
      const port = success(await guest.run('cat port')).trim();
      const pair = (protocol: string) =>
        guest.run(
          `HOME="$PWD/home" ./handspike-agent pair --hub ${protocol}://127.0.0.1:${port} --node node-a --state "$PWD/state" --no-wait`,
        );
      const plain = await pair('http');
      expect(plain.code).not.toBe(0);
      expect(plain.stderr).toMatch(/https/iu);
      const pending = z
        .object({ code: z.string() })
        .parse(JSON.parse(success(await pair('https'))));
      success(await hub('approve', node, '--code', pending.code));
      expect(JSON.parse(success(await pair('https')))).toMatchObject({ node, state: 'paired' });
      let agent = startAgent();
      await live();
      expect(agent.output()).toContain('Listening on 127.0.0.1:');
      expect(inspect()).toMatchObject({ access: undefined, adoption: undefined });
      await expect
        .poll(async () => (await plan('--sudo')).plan.run.map((item) => item.operation.id), wait)
        .toContain('jobs.schedule:tick');
      success(
        await guest.run(
          'HOME="$PWD/home" ./handspike apply --yes --sudo-stdin',
          Bun.file(machine.passwordFile),
        ),
      );
      await ready();

      // Ordinary loss of the Hub permits a delegated upgrade. No inbound
      // connection from Handspike is available, even when the path returns.
      first.hold(true);
      if (linux) {
        await publish('18.2');
        await expect.poll(version, wait).toBe('18.2');
      }
      first.hold(false);
      await live();
      await ready();
      const initial = inspect().opened;
      declare({});
      success(await hub('apply', node, '--yes'));
      expect(inspect().opened).toBe(initial);
      declare({ route: route(two), tail: marker('after-switch') });
      const valid = await plan();
      expect(valid.plan.run[0]?.operation.network).toBe('agent');
      expect((await hub('apply', node, '--yes')).code).not.toBe(0);
      success(await hub('apply', node, '--yes', '--digest', valid.digest));
      expect(inspect().opened).toBeGreaterThan(initial);
      first.hold(true);
      await live();
      expect(JSON.parse(success(await cli('state'))).node).toBe(node);
      success(await guest.run('test -f home/after-switch'));
      first.hold(false);

      declare({ route: route('down'), tail: marker('after-repair') });
      const bad = await plan();
      // The CLI loses the path too. The operator supervises and repairs the
      // disposable guest over the rig's separate control connection.
      guest.leave(`exec env HOME="$PWD/home" ./handspike apply --yes --digest ${bad.digest}`);
      await expect
        .poll(async () => success(await guest.run('cat home/route')).trim(), wait)
        .toBe('down');
      expect(inspect().hold?.phase).toBe('changing');
      const tick = async () => (await guest.run('cat home/tick.log')).stdout;
      const before = await tick();
      if (linux) {
        await publish('18.3');
        expect(
          success(await guest.run('LC_ALL=C apt-cache policy handspike-network-example')),
        ).toContain('Candidate: 18.3');
      }
      // The local 60-second verification deadline expires while disconnected.
      await Bun.sleep(65000);
      await expect.poll(tick, wait).not.toBe(before);
      if (linux) {
        expect(await version()).toBe('18.2');
      }
      success(await guest.run('test -f state/network-hold.json && test ! -e home/after-repair'));
      await agent.stop();
      await service.stop();
      service = await serve();
      agent = startAgent();
      await expect.poll(async () => agent.output(), wait).toContain('Listening on 127.0.0.1:');
      expect(inspect().hold).not.toBeNull();
      await Bun.sleep(20000);
      if (linux) {
        expect(await version()).toBe('18.2');
      }
      success(await guest.run(`echo ${two} >home/route`));
      await live();
      await expect.poll(() => inspect().runs.at(-1)?.endedAt, wait).toBeDefined();
      expect(inspect().runs.at(-1)?.operations).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: 'scripts.step:route', status: 'failed' }),
          expect.objectContaining({ id: 'scripts.step:tail', status: 'skipped' }),
        ]),
      );
      const count = inspect().runs.length;
      expect((await hub('apply', node, '--yes', '--digest', bad.digest)).code).not.toBe(0);
      success(await hub('verify-network', node));
      expect(
        (await plan()).plan.run.some((entry) => entry.operation.id === 'scripts.step:route'),
      ).toBe(true);
      expect((await cli('apply --yes')).code).not.toBe(0);
      expect((await hub('apply', node, '--yes', '--digest', bad.digest)).code).not.toBe(0);
      await Bun.sleep(20000);
      expect(inspect().runs).toHaveLength(count);
      success(
        await guest.run(
          `test "$(cat home/route)" = ${two} && test ! -e home/after-repair && test -f state/network-hold.json`,
        ),
      );
      if (linux) {
        expect(await version()).toBe('18.2');
      }

      declare({ route: route(two), tail: marker('after-repair') });
      const repaired = await plan();
      expect(repaired.plan.recovery?.proof).toBeDefined();
      success(await cli(`apply --yes --digest ${repaired.digest}`));
      expect(inspect().hold).toBeNull();
      success(await guest.run('test -f home/after-repair && test ! -e state/network-hold.json'));
      await ready();
      if (linux) {
        second.hold(true);
        await publish('18.4');
        await expect.poll(version, wait).toBe('18.4');
        second.hold(false);
        await live();
        await ready();
      }
      // A Hub restored from before a failed change knows neither its run nor its hold. The Agent
      // names the hold, and the same checks and approval clear it.
      const copy = join(scratch, 'copy.db');
      const source = openDatabase(database);
      try {
        source.run('VACUUM INTO ?', [copy]);
      } finally {
        source.close();
      }
      declare({ route: route('down'), tail: marker('after-restore') });
      const lost = await plan();
      guest.leave(`exec env HOME="$PWD/home" ./handspike apply --yes --digest ${lost.digest}`);
      await expect
        .poll(async () => success(await guest.run('cat home/route')).trim(), wait)
        .toBe('down');
      await agent.stop();
      await service.stop();
      for (const suffix of ['-wal', '-shm']) {
        rmSync(`${database}${suffix}`, { force: true });
      }
      copyFileSync(copy, database);
      success(await runOnMac(['bun', hubMain, 'store', 'confirm-restore', '--database', database]));
      expect(inspect().hold).toBeNull();
      service = await serve();
      success(await guest.run(`test -f state/network-hold.json && echo ${two} >home/route`));
      agent = startAgent();
      await live();
      await expect
        .poll(() => inspect().hold, wait)
        .toMatchObject({ operation: 'scripts.step:route', phase: 'failed' });
      const taken = inspect();
      expect(taken.runs.map(({ run }) => run)).not.toContain(taken.hold?.run);
      const shown = { operation: 'scripts.step:route', run: taken.hold?.run };
      expect(JSON.parse(success(await cli('state')))).toMatchObject({
        behind: null,
        networkHold: shown,
      });
      expect(JSON.parse(success(await hub('list', '--fleet', checkout)))).toMatchObject([
        { networkHold: shown, node },
      ]);
      declare({ route: route(two), tail: marker('after-restore') });
      await expect.poll(async () => (await plan()).plan.recovery, wait).toMatchObject(shown);
      const unchecked = await plan();
      expect((await cli(`apply --yes --digest ${unchecked.digest}`)).code).not.toBe(0);
      success(await guest.run('test -f state/network-hold.json && test ! -e home/after-restore'));
      success(await hub('verify-network', node));
      expect(inspect().hold?.phase).toBe('verified');
      const approved = await plan();
      success(await cli(`apply --yes --digest ${approved.digest}`));
      expect(inspect().hold).toBeNull();
      success(await guest.run('test -f home/after-restore && test ! -e state/network-hold.json'));
      await ready();
      expect(JSON.parse(success(await hub('activity', node)))).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ event: 'cleared', subject: 'network:recovery' }),
          expect.objectContaining({ event: 'completed', source: 'job' }),
        ]),
      );
      writeFileSync(jobs, '{}\n');
      success(
        await guest.run(
          'HOME="$PWD/home" ./handspike apply --yes --sudo-stdin',
          Bun.file(machine.passwordFile),
        ),
      );
      await ready();

      if (linux) {
        const identity = await approveAccess(machine, root, scratch, builds.folder(), hub);
        expect(inspect().adoption).toBeUndefined();
        declare({ route: route(one), tail: marker('after-ssh') });
        expect((await plan()).plan.held.map((entry) => entry.id)).toContain('scripts.step:route');
        const sshPlan = await plan(...identity);
        expect(sshPlan.plan.run[0]?.operation.network).toBe('access');
        await root('cd /home/hsnetadmin/.ssh && mv authorized_keys suspended');
        const failed = await hub('apply', node, '--yes', '--digest', sshPlan.digest, ...identity);
        expect(failed.code).not.toBe(0);
        expect(
          runRecordSchema.parse(JSON.parse(failed.stdout).run).operations[0]?.detail,
        ).toContain('fresh SSH login');
        await live();
        expect((await hub('verify-network', node, ...identity)).code).not.toBe(0);
        success(await guest.run('test ! -e home/after-ssh'));
        await root('cd /home/hsnetadmin/.ssh && mv suspended authorized_keys');
        success(await hub('verify-network', node, ...identity));
        const verified = await plan(...identity);
        expect(verified.plan.recovery?.proof).toBeDefined();
        success(await hub('apply', node, '--yes', '--digest', verified.digest, ...identity));
        success(await guest.run('test -f home/after-ssh'));
        expect(inspect().hold).toBeNull();
        await ready();
      }
    },
    900000,
  );
}
