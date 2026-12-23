import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { planAnswerSchema, runRecordSchema, stateAnswerSchema } from '@handspike/api/requests.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, onTestFinished, test } from 'vite-plus/test';
import { z } from 'zod';

import { status } from './index.js';
import type { Machine } from './index.js';
import {
  compile,
  gatewayOf,
  guestOf,
  hubMain,
  hubServing,
  relayTo,
  runOnMac,
  shellWord,
} from './shipped.js';
import type { CommandResult, OnEnd } from './shipped.js';
import { askpassPath, passwordPath, writeCredential } from './state.js';

// Only the rig administrator prepares the disposable account and changes its
// policy. The serving Hub has neither an SSH route nor an administrator password.
const name = 'hspermission';
const node = 'node-a';
const marker = '/var/handspike-permissions/marked';
const touch = '/usr/bin/touch';
const script = {
  apply: `/usr/bin/sudo -k -n -u root -- ${touch} ${marker}`,
  check: `test -f ${marker}`,
  passwordlessSudo: [{ args: [marker], command: touch }],
};
const userOnly = { apply: 'touch local', check: 'test -f local' };
const dynamic = (file: string) => ({
  apply: `command=/usr/bin/id
    uid=$(/usr/bin/sudo -k -A -- "$command" -u) || exit 17
    test "$uid" = 0 && touch ${file}`,
  check: `test -f ${file}`,
});

// Each part of it leaves a file, `mark` and its own name, once it has run for longer than the limit.
const slow = (mark: string) => ({
  apply: `(sleep 6; touch ${mark}-group) &
    /usr/bin/perl -e 'use POSIX; fork and wait and exit; setsid(); sleep 6; open F, ">", "${mark}-session"' &
    touch ${mark}-started
    sleep 6
    touch ${mark}-end`,
  changeTimeoutSeconds: 2,
  check: `test -f ${mark}-end`,
  elevation: 'root',
});

function success(result: CommandResult) {
  expect(result.code, result.stderr).toBe(0);
  return result.stdout;
}

const ids = (rows: readonly { id: string }[]) => rows.map(({ id }) => id);

const applySchema = z.object({ outcome: z.string(), record: runRecordSchema.optional() });

// Use a distinct random login on the guest. Only the rig's private scratch
// SSH helper and account setup see it outside the one-run authorization.
function managedLogin(machine: Machine, scratch: string) {
  const password = `Aa9${crypto.randomUUID().replaceAll('-', '')}`;
  writeCredential(scratch, name, password);
  const managed = {
    ...machine,
    askpassFile: askpassPath(scratch, name),
    passwordFile: passwordPath(scratch, name),
    user: name,
  };
  return { managed, password };
}

for (const kind of ['linux', 'macos'] as const) {
  test.runIf(process.env.HANDSPIKE_RIG === '1')(
    `operator-owned sudo rules and one-run authorization on ${kind}`,
    async () => {
      const rig = await status({
        stateDir: process.env.HANDSPIKE_RIG_STATE ?? '.scratch/test-rig',
      });
      const machine = rig?.machines.find((m) => m.kind === kind);
      if (!rig || !machine) {
        throw new Error(`Start the ${kind} guest first`);
      }
      const scratch = makeScratchDirectory('p');
      const { managed, password } = managedLogin(machine, scratch);
      const ends: (() => Promise<void> | void)[] = [];
      const onEnd: OnEnd = (stop) => {
        ends.push(stop);
      };
      const operator = guestOf(machine, rig.knownHostsFile, 'handspike-permissions', onEnd);
      const guest = guestOf(managed, rig.knownHostsFile, 'handspike-permissions', onEnd);
      const root = async (body: string, input = '') =>
        success(
          await operator.run(
            `/usr/bin/sudo -k -S -p '' /bin/sh -ec ${shellWord(body)}`,
            new Blob([await Bun.file(machine.passwordFile).text(), input]),
            false,
          ),
        );
      const linux = kind === 'linux';
      const home = linux ? '/home/hspermission' : '/Users/hspermission';
      const policy = async (
        allowed: boolean | 'everything' | 'with-password',
        defaults = 'listpw=never, verifypw=always',
      ) => {
        const everything = `${name} ALL=(ALL) ALL`;
        const rules = {
          // The defaults and the order an operator gets by adding one line for the account.
          everything: [everything, `${name} ALL=(ALL) NOPASSWD: ALL`],
          listed: [
            `Defaults:${name} ${defaults}`,
            `${name} ALL=(root) PASSWD: /usr/bin/id -u`,
            ...(allowed === true ? [`${name} ALL=(root) NOPASSWD: ${touch} ${marker}`] : []),
          ],
          'with-password': [everything],
        }[typeof allowed === 'string' ? allowed : 'listed'];
        await root(`umask 077
          printf '%s\\n' ${rules.map(shellWord).join(' ')} > /etc/sudoers.d/handspike-permissions.tmp
          chmod 440 /etc/sudoers.d/handspike-permissions.tmp
          /usr/sbin/visudo -cf /etc/sudoers.d/handspike-permissions.tmp
          mv /etc/sudoers.d/handspike-permissions.tmp /etc/sudoers.d/handspike-permissions`);
      };
      const database = join(scratch, 'h', 'hub.db');
      const checkout = join(scratch, 'fleet');
      const base = join(checkout, 'layers', 'base');
      const host = join(checkout, 'fleet', 'hosts');
      mkdirSync(host, { recursive: true });
      mkdirSync(base, { recursive: true });
      writeFileSync(join(base, 'packages.yaml'), 'inventory: false\nitems: []\n');
      // Keep scheduled check-ins out of the revocation window. Refresh explicitly.
      writeFileSync(
        join(host, 'node-a.yaml'),
        `name: node-a\nos: ${linux ? 'debian' : 'darwin'}\naccess: user\ncheckInInterval: 3600\n`,
      );
      const declare = (steps: object) =>
        writeFileSync(join(base, 'scripts.yaml'), JSON.stringify(steps));
      declare({ local: userOnly, mark: script });
      const hub = (...args: string[]) =>
        runOnMac(['bun', hubMain, 'node', ...args, '--database', database]);
      const cli = (args: string, stdin?: Blob) =>
        guest.run(`./handspike ${args} --format json`, stdin);
      const preview = async (sudo = false) => {
        const result = await cli(sudo ? 'plan --sudo' : 'plan');
        const answer = planAnswerSchema.parse(JSON.parse(success(result)));
        if (answer.outcome !== 'planned') {
          throw new Error('Waiting for a plan');
        }
        expect(result.stdout).not.toContain(marker);
        return answer;
      };
      const apply = async (sudo = false, digest?: string) => {
        const ran = await cli(
          `apply --yes${sudo ? ' --sudo-stdin' : ''}${digest ? ` --digest ${digest}` : ''}`,
          sudo ? new Blob([password, '\n']) : undefined,
        );
        if ((ran.stdout + ran.stderr).includes(password)) {
          throw new Error('Password in CLI output');
        }
        expect(ran.stdout).not.toContain(marker);
        const answer = applySchema.parse(JSON.parse(ran.stdout));
        return {
          code: ran.code,
          operations: answer.record?.operations ?? [],
          outcome: answer.outcome,
        };
      };
      const refresh = async () => {
        success(await hub('inventory', node, '--refresh'));
      };
      const wait = { interval: 1500, timeout: 120000 };
      const noAccess = async () => {
        expect((await guest.run('/usr/bin/sudo -k -n -- /usr/bin/id -u')).code).not.toBe(0);
        expect((await guest.run('test ! -w /etc/sudoers && test ! -w /etc/sudoers.d')).code).toBe(
          0,
        );
      };
      await root(`! id ${name} >/dev/null 2>&1 || exit 1
        test ! -e ${home}
        test ! -e /etc/sudoers.d/handspike-permissions
        test ! -e /etc/sudoers.d/handspike-permissions.tmp
        test ! -e /var/handspike-permissions
        mkdir -m 755 /var/handspike-permissions`);
      // Keep cleanup failures distinct from the assertion that ended the test.
      onTestFinished(async () => {
        await root(`if test -e /etc/sudoers.d/handspike-permissions; then rm /etc/sudoers.d/handspike-permissions; fi
          if test -e /etc/sudoers.d/handspike-permissions.tmp; then rm /etc/sudoers.d/handspike-permissions.tmp; fi
          rm -r /var/handspike-permissions
          if id hspermission >/dev/null 2>&1; then
            ${
              linux
                ? `# systemd can keep the user manager alive after the last SSH session.
              loginctl terminate-user hspermission 2>/dev/null || true
              for attempt in $(seq 1 20); do
                pgrep -u hspermission >/dev/null || break
                sleep 1
              done
              userdel hspermission`
                : `dseditgroup -o edit -d hspermission -t user com.apple.access_ssh
              dscl . -delete /Users/hspermission`
            }
          fi
          ${linux ? 'if test -d /home/hspermission; then rm -r /home/hspermission; fi' : 'if test -d /Users/hspermission; then rm -r /Users/hspermission; fi'}`);
      });
      try {
        if (linux) {
          await root(
            `useradd -m -s /bin/bash ${name}
            chpasswd`,
            `${name}:${password}\n`,
          );
        } else {
          await root(
            `! id 6401 >/dev/null 2>&1 || exit 1
            dscl . -create /Users/hspermission
            dscl . -create /Users/hspermission UniqueID 6401
            dscl . -create /Users/hspermission PrimaryGroupID 20
            dscl . -create /Users/hspermission UserShell /bin/bash
            dscl . -create /Users/hspermission NFSHomeDirectory /Users/hspermission
            mkdir -m 700 /Users/hspermission
            chown hspermission:staff /Users/hspermission
            dseditgroup -o edit -a hspermission -t user com.apple.access_ssh
            dscl . >/dev/null`,
            `passwd /Users/hspermission ${password}\n`,
          );
        }
        await expect.poll(async () => (await guest.reset()).code, wait).toBe(0);
        await noAccess();
        const address = gatewayOf(machine);
        const serving = hubServing(database, address, onEnd);
        await serving.start(['bun', hubMain], ['--fleet', checkout]);
        const relay = await relayTo(address, serving.port, onEnd);
        for (const [program, binary] of [
          ['agent', 'handspike-agent'],
          ['cli', 'handspike'],
        ] as const) {
          // oxlint-disable-next-line eslint/no-await-in-loop -- compile and upload one at a time.
          const built = await compile(program, machine, scratch);
          success(
            // oxlint-disable-next-line eslint/no-await-in-loop -- upload each compiled binary.
            await guest.run(`umask 077; cat > ${binary} && chmod 700 ${binary}`, Bun.file(built)),
          );
        }
        const pair = `./handspike-agent pair --hub ${shellWord(relay.origin)} --node node-a --state "$PWD/state"`;
        const asked = z
          .object({ code: z.string() })
          .parse(JSON.parse(success(await guest.run(`${pair} --no-wait`))));
        success(await hub('approve', node, '--code', asked.code));
        success(await guest.run(pair));
        await noAccess();
        const agent = guest.leave(
          'exec ./handspike-agent serve --listen 127.0.0.1:0 --state "$PWD/state" --check-in-interval 3600',
        );
        await expect
          .poll(async () => (await hub('inventory', node, '--refresh')).code, wait)
          .toBe(0);
        await expect
          .poll(async () => (await preview()).plan.run.map((row) => row.operation.id), wait)
          .toEqual(['scripts.step:local']);
        expect((await cli('apply --yes')).code).not.toBe(0);
        success(await guest.run('test ! -f "$HOME/local"'));
        writeFileSync(join(base, 'grants.yaml'), '[apply]\n');
        const local = await apply();
        expect(local.operations).toMatchObject([{ id: 'scripts.step:local', status: 'completed' }]);
        success(await guest.run('test -f "$HOME/local"'));
        await noAccess();

        // The operator controls listing, the exact rule and its withdrawal.
        await policy(true, 'listpw=always, verifypw=always');
        await refresh();
        expect((await preview()).plan.held[0]?.reason).toMatchObject({ sudoPermission: 'unknown' });
        await policy(false);
        await refresh();
        expect((await preview(true)).plan.held[0]?.reason).toMatchObject({
          sudoPermission: 'denied',
        });
        await policy(true);
        await refresh();
        const approved = await preview();
        expect(approved.plan.run.map((row) => row.operation.id)).toEqual(['scripts.step:mark']);
        success(await guest.run(`test ! -e ${marker}`));
        await policy(false);
        const revoked = await apply(false, approved.digest);
        expect(revoked.operations).toMatchObject([
          {
            detail: expect.stringMatching(/passwordless sudo.*denied.*Check.*policy/u),
            id: 'scripts.step:mark',
            status: 'failed',
          },
        ]);
        success(await guest.run(`test ! -e ${marker}`));
        await policy(true);
        await refresh();
        expect((await apply()).code).toBe(0);
        success(await guest.run(`test -f ${marker}`));
        await noAccess();

        // No authorization can add an undeclared local permission.
        const settled = { local: userOnly, mark: script };
        declare({
          ...settled,
          refused: {
            apply: '/usr/bin/sudo -k -A -- /usr/bin/touch /var/handspike-permissions/other',
            check: 'exit 1',
            elevation: 'sudo',
          },
        });
        expect((await apply(true)).operations).toMatchObject([
          { detail: expect.stringContaining('policy'), status: 'failed' },
        ]);
        success(await guest.run('test ! -e /var/handspike-permissions/other'));
        declare({ ...settled, first: dynamic('first') });
        expect((await apply()).code).toBe(80);
        expect((await preview()).plan.held[0]?.needsSudo).toBe('discovered');
        await policy(true, 'listpw=never, verifypw=never');
        success(await guest.run('sudo -k -n -v'));
        // Sudo never asks for the supplied password, so nothing receives it.
        expect((await apply(true)).operations).toMatchObject([
          {
            detail: expect.stringMatching(/could not be confirmed.*verifypw/u),
            reason: 'needs-sudo',
            status: 'failed',
          },
        ]);
        success(await guest.run('test ! -e "$HOME/first"'));
        await policy(true);
        expect((await apply(true)).code).toBe(0);
        success(await guest.run('test -f "$HOME/first"'));
        declare({ ...settled, again: dynamic('again'), first: dynamic('first') });
        expect((await apply()).operations).toMatchObject([
          { id: 'scripts.step:again', reason: 'needs-sudo', status: 'failed' },
        ]);
        success(await guest.run('test ! -e "$HOME/again"'));
        await noAccess();

        // A rule for one command releases only the elevated step that lists it.
        const placed = '/var/handspike-permissions/placed';
        const listed = {
          apply: `${script.apply} && touch listed`,
          check: 'test -f listed',
          elevation: 'sudo',
          passwordlessSudo: script.passwordlessSudo,
        };
        const whole = {
          apply: `test "$(id -u)" = 0 && touch ${placed}`,
          check: `test "$(id -u)" = 0 || exit 3; test -f ${placed}`,
          elevation: 'root',
        };
        const elevated = { ...settled, listed, whole };
        const planIds = async () => {
          const { plan } = await preview();
          return { held: ids(plan.held), run: ids(plan.run.map((row) => row.operation)) };
        };
        declare(elevated);
        await refresh();
        await expect.poll(planIds, wait).toMatchObject({ held: ['scripts.step:whole'] });
        expect((await planIds()).run).toContain('scripts.step:listed');
        expect((await apply()).operations).toContainEqual(
          expect.objectContaining({ id: 'scripts.step:listed', status: 'completed' }),
        );
        success(await guest.run(`test -f "$HOME/listed" && test ! -e ${placed}`));

        // Full passwordless sudo releases the root step, and removing it stops the approved plan.
        await policy('everything');
        const released = async () => {
          await refresh();
          return (await preview()).plan.fullPasswordlessSudo;
        };
        await expect.poll(released, wait).toBe(true);
        expect(await planIds()).toEqual({ held: [], run: ['scripts.step:whole'] });
        const reviewed = await preview();
        await policy(true);
        expect((await apply(false, reviewed.digest)).operations).toMatchObject([
          { id: 'scripts.step:whole', reason: 'needs-sudo', status: 'failed' },
        ]);
        success(await guest.run(`test ! -e ${placed}`));
        await refresh();
        expect((await planIds()).held).toEqual(['scripts.step:whole']);
        await policy('everything');
        await expect.poll(released, wait).toBe(true);
        expect(await apply()).toMatchObject({
          code: 0,
          operations: [{ id: 'scripts.step:whole', status: 'completed' }],
        });
        success(await guest.run(`test -f ${placed} && test ! -O ${placed}`));

        // A password the Node does not need leaves the run going.
        const second = { ...whole, apply: `touch ${placed}2`, check: `test -f ${placed}2` };
        declare({ ...elevated, second });
        expect((await apply(true)).code).toBe(0);
        success(await guest.run(`test -f ${placed}2`));

        // A root step past its limit is stopped with everything it started, whatever its session.
        const later = '/var/handspike-permissions/later';
        const stoppedAtLimit = [
          {
            detail: expect.stringMatching(/apply timed out at its limit of 2 s, and was stopped/u),
            outcomeUnknown: false,
            status: 'failed',
          },
        ];
        const onlyStarted = async (mark: string) => {
          // Longer than anything the step started would take.
          await Bun.sleep(8000);
          success(
            await guest.run(
              `test -f ${mark}-started && test ! -e ${mark}-group && test ! -e ${mark}-session && test ! -e ${mark}-end`,
            ),
          );
        };
        declare({ ...elevated, second, slow: slow(later) });
        expect((await apply()).operations).toMatchObject(stoppedAtLimit);
        await onlyStarted(later);
        await policy('with-password');
        await refresh();
        declare({ ...elevated, second, slow: slow(`${later}-asked`) });
        // An authorized run checks the earlier root steps again, so it holds more than the slow one.
        const authorized = (await apply(true)).operations;
        expect(authorized.filter(({ id }) => id === 'scripts.step:slow')).toMatchObject(
          stoppedAtLimit,
        );
        await onlyStarted(`${later}-asked`);

        // The managed account cannot stop what its own script runs through sudo, so nobody knows how
        // that step ends, and nothing follows it.
        await policy('everything');
        await expect.poll(released, wait).toBe(true);
        const escaped = {
          apply: `/usr/bin/sudo -k -A -u root -- /bin/sh -c 'sleep 15; touch ${later}-escaped'`,
          changeTimeoutSeconds: 2,
          check: `test -f ${later}-escaped`,
          elevation: 'sudo',
        };
        declare({ ...elevated, escaped, following: dynamic('following'), second });
        expect((await apply()).operations).toMatchObject([
          {
            detail: expect.stringMatching(/limit of 2 s.*may still run/u),
            id: 'scripts.step:escaped',
            outcomeUnknown: true,
            status: 'failed',
          },
          { id: 'scripts.step:following', status: 'skipped' },
        ]);
        success(await guest.run(`test ! -e ${later}-escaped && test ! -e "$HOME/following"`));
        await expect
          .poll(async () => (await guest.run(`test -f ${later}-escaped`)).code, wait)
          .toBe(0);
        declare({ ...elevated, second });

        // Later proofs wait for scheduled check-ins, which report the scheduler and run root checks.
        writeFileSync(
          join(host, 'node-a.yaml'),
          `name: node-a\nos: ${linux ? 'debian' : 'darwin'}\naccess: user\ncheckInInterval: 10\n`,
        );
        await refresh();

        // A system schedule installs and leaves with an ordinary apply that an operator starts.
        const jobs = join(base, 'jobs.yaml');
        for (const schedule of [
          "sync: {command: /usr/bin/true, log: ~/sync.log, availability: unattended, schedule: {at: ['03:00']}}\n",
          '{}\n',
        ]) {
          writeFileSync(jobs, schedule);
          // oxlint-disable-next-line eslint/no-await-in-loop -- install, then remove.
          await expect.poll(planIds, wait).toEqual({ held: [], run: ['jobs.schedule:sync'] });
          // oxlint-disable-next-line eslint/no-await-in-loop -- install, then remove.
          expect(await apply()).toMatchObject({
            code: 0,
            operations: [{ id: 'jobs.schedule:sync', status: 'completed' }],
          });
        }

        // Scheduled check-ins now run the root check, and report what it finds.
        const drifted = async () => {
          const state = stateAnswerSchema.parse(JSON.parse(success(await cli('state'))));
          return state.drift?.things.map(({ outcome, thing }) => [thing, outcome]);
        };
        await expect.poll(drifted, wait).toEqual([]);
        await root(`rm ${placed}2`);
        await expect.poll(drifted, wait).toEqual([['scripts.step:second', 'drifted']]);

        // Root work declared while the Node is away reaches it in catch-up, with no command there.
        const third = { ...whole, apply: `touch ${placed}3`, check: `test -f ${placed}3` };
        relay.hold(true);
        declare({ ...elevated, second, third });
        if (linux) {
          writeFileSync(
            join(base, 'packages.yaml'),
            'inventory: false\nitems: [{manager: apt, name: hello}]\n',
          );
        }
        await expect
          .poll(async () => (await hub('apply', node, '--yes')).stdout, wait)
          .toContain('not-pushed');
        relay.hold(false);
        const arrived = `test -f ${placed}2 && test -f ${placed}3${linux ? ' && dpkg -s hello' : ''}`;
        await expect.poll(async () => (await guest.run(arrived)).code, wait).toBe(0);
        // The run has ended and reported once nothing is left to plan.
        await expect.poll(planIds, wait).toEqual({ held: [], run: [] });
        if (linux) {
          await root('DEBIAN_FRONTEND=noninteractive apt-get purge -y -q hello');
        }
        if (agent.output().includes(password)) {
          throw new Error('Password in Agent output');
        }
      } finally {
        for (const stop of ends.toReversed()) {
          // oxlint-disable-next-line eslint/no-await-in-loop -- stop the Agent before the Hub.
          await stop();
        }
      }
    },
    600000,
  );
}
