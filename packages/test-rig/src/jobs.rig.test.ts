import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { planAnswerSchema } from '@handspike/api/requests.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, test } from 'vite-plus/test';
import { z } from 'zod';

import { status } from './index.js';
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

const success = (result: CommandResult) => {
  expect(result.code, `${result.stderr} ${result.stdout}`).toBe(0);
  return result.stdout;
};
const node = 'node-a';
const events = z.array(
  z.looseObject({ event: z.string(), source: z.string(), subject: z.string() }),
);

for (const kind of ['linux', 'macos'] as const) {
  test.runIf(process.env.HANDSPIKE_RIG === '1')(
    `native jobs on ${kind} execute offline and replay their outcomes`,
    async () => {
      const rig = await status({
        stateDir: process.env.HANDSPIKE_RIG_STATE ?? '.scratch/test-rig',
      });
      const machine = rig?.machines.find((m) => m.kind === kind);
      if (!rig || !machine) {
        throw new Error(`Start the ${kind} guest first`);
      }
      const ends: (() => Promise<void> | void)[] = [];
      const onEnd: OnEnd = (stop) => {
        ends.push(stop);
      };
      const guest = guestOf(machine, rig.knownHostsFile, 'handspike-jobs', onEnd);
      const scratch = makeScratchDirectory('jobs');
      const database = join(scratch, 'hub', 'hub.db');
      const checkout = join(scratch, 'fleet');
      const base = join(checkout, 'layers', 'base');
      mkdirSync(join(checkout, 'fleet', 'hosts'), { recursive: true });
      mkdirSync(base, { recursive: true });
      writeFileSync(
        join(checkout, 'fleet', 'hosts', 'node-a.yaml'),
        `name: node-a\nos: ${kind === 'linux' ? 'debian' : 'darwin'}\ncheckInInterval: 10\ngrants: [apply]\n`,
      );
      writeFileSync(join(base, 'packages.yaml'), 'inventory: false\nitems: []\n');
      const file = join(base, 'jobs.yaml');
      const common = { availability: 'unattended', schedule: { everyMinutes: 1 } };
      const declared = {
        failure: {
          ...common,
          // The change log shows the declared arguments, so only the output holds the whole text.
          args: ['-c', 'echo private-""output >&2; exit 23'],
          command: '/bin/sh',
          log: '~/failure.log',
        },
        identity: {
          ...common,
          account: 'root',
          args: ['-un'],
          command: '/usr/bin/id',
          log: '/var/log/handspike-jobs-proof.log',
        },
      };
      const declare = (jobs: object) => {
        writeFileSync(file, JSON.stringify(jobs));
      };
      declare(declared);
      const hub = (...args: string[]) =>
        runOnMac(['bun', hubMain, 'node', ...args, '--database', database]);
      const cli = (args: string, stdin?: Blob) =>
        guest.run(`HOME="$PWD/home" ./handspike ${args} --format json`, stdin);
      const password = () => Bun.file(machine.passwordFile);
      try {
        success(await guest.reset());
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
            // oxlint-disable-next-line eslint/no-await-in-loop -- one upload at a time.
            await guest.run(`umask 077; cat > ${binary} && chmod 700 ${binary}`, Bun.file(built)),
          );
        }
        success(await guest.run('mkdir home'));
        const pair = (extra: string) =>
          guest.run(
            `HOME="$PWD/home" ./handspike-agent pair --hub ${shellWord(relay.origin)} --node node-a --state "$PWD/state" ${extra}`,
          );
        const asked = z
          .object({ code: z.string() })
          .parse(JSON.parse(success(await pair('--no-wait'))));
        success(await hub('approve', node, '--code', asked.code));
        success(await pair(''));
        const agent = guest.leave(
          'HOME="$PWD/home" exec ./handspike-agent serve --listen 127.0.0.1:0 --state "$PWD/state" --check-in-interval 10',
        );
        const wait = { interval: 2000, timeout: 150000 };
        const preview = async () => {
          const answer = planAnswerSchema.parse(
            JSON.parse(success(await cli('plan --sudo --approve-jobs'))),
          );
          if (answer.outcome !== 'planned') {
            throw new Error('Waiting for a plan');
          }
          return answer;
        };
        await expect
          .poll(async () => (await preview()).plan.run.map((o) => o.operation.id), wait)
          .toContain('jobs.schedule:identity');
        const { digest } = await preview();
        success(
          await cli(`apply --sudo-stdin --yes --approve-jobs --digest ${digest}`, password()),
        );
        relay.hold(true);
        await expect
          .poll(async () => (await guest.run('cat home/failure.log')).stdout, wait)
          .toContain('private-output');
        await expect
          .poll(
            async () =>
              (
                await guest.run('sudo -S -p "" cat /var/log/handspike-jobs-proof.log', password())
              ).stdout.trim(),
            wait,
          )
          .toContain('root');
        relay.hold(false);
        const activity = async () => {
          const text = success(await hub('activity', node));
          expect(text).not.toContain('private-output');
          return events.parse(JSON.parse(text)).filter((e) => e.source === 'job');
        };
        await expect.poll(activity, wait).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ event: 'completed', subject: 'jobs.schedule:identity' }),
            expect.objectContaining({
              event: 'failed',
              occurrence: expect.objectContaining({ exitCode: 23 }),
              subject: 'jobs.schedule:failure',
            }),
          ]),
        );
        expect(JSON.parse(success(await hub('jobs', node)))).toHaveLength(2);
        expect((await preview()).plan.run).toHaveLength(0);
        // A report can arrive before the Agent connection is ready to accept a run.
        await expect
          .poll(async () => (await hub('inventory', node, '--refresh')).code, wait)
          .toBe(0);
        // A job that runs until the test lets it end, changed and then removed while it runs.
        const home = `${success(await guest.run('pwd')).trim()}/home`;
        const slow = (mark: string) => ({
          ...common,
          args: ['-c', `echo ${mark}; while [ ! -e ${home}/end ]; do sleep 1; done`],
          command: '/bin/sh',
          log: '~/slow.log',
        });
        const starts = async (mark: string) =>
          (await guest.run('cat home/slow.log')).stdout.split('\n').filter((line) => line === mark)
            .length;
        const apply = () => cli('apply --sudo-stdin --yes', password());
        const slowJob = async () =>
          z
            .array(z.looseObject({ name: z.string() }))
            .parse(JSON.parse(success(await hub('jobs', node))))
            .find(({ name }) => name === 'slow');
        const unscheduled = async () =>
          z
            .looseObject({ unscheduledJobs: z.array(z.string()).optional() })
            .parse(JSON.parse(success(await cli('state')))).unscheduledJobs;
        declare({ ...declared, slow: slow('before') });
        success(await apply());
        await expect.poll(() => starts('before'), wait).toBe(1);
        await expect.poll(slowJob, wait).toMatchObject({ enabled: true, registered: true });
        const old = z
          .looseObject({ installation: z.string(), installedAt: z.string() })
          .parse(await slowJob());
        declare({ ...declared, slow: slow('after') });
        expect((await apply()).code).not.toBe(0);
        // An unchanged capture is not reported again, so read the switch on the guest itself.
        const root = kind === 'linux' ? '/var/lib/handspike-jobs' : '/var/db/handspike-jobs';
        expect(success(await guest.run(`cat ${root}/${old.installation}/enabled`))).toBe(
          old.installedAt,
        );
        expect(await unscheduled()).toBeUndefined();
        success(await guest.run('touch home/end'));
        await expect.poll(() => starts('before'), wait).toBeGreaterThan(1);
        success(await apply());
        success(await guest.run('rm home/end'));
        await expect.poll(() => starts('after'), wait).toBeGreaterThan(0);
        await expect
          .poll(async () => (await slowJob())?.installation, wait)
          .not.toBe(old.installation);
        declare(declared);
        expect((await apply()).code).not.toBe(0);
        await expect
          .poll(slowJob, wait)
          .toMatchObject({ enabled: false, mayStillRun: true, status: 'not-scheduled' });
        expect(await unscheduled()).toEqual(['slow']);
        const last = z.looseObject({ installation: z.string() }).parse(await slowJob());
        success(await guest.run('touch home/end'));
        // The runner holds its journal until it has recorded the end of the command.
        const free = `/usr/bin/perl -MFcntl=:flock -e 'open my $f, "<", shift or exit 1; flock($f, LOCK_SH | LOCK_NB) or exit 2' ${root}/${last.installation}/events.jsonl`;
        await expect.poll(async () => (await guest.run(free)).code, wait).toBe(0);
        declare({});
        success(await apply());
        await expect
          .poll(async () => JSON.parse(success(await hub('jobs', node))), wait)
          .toEqual([]);
        expect((await activity()).length).toBeGreaterThanOrEqual(4);
        expect(agent.output()).not.toContain('private-output');
      } finally {
        for (const end of ends.toReversed()) {
          // oxlint-disable-next-line eslint/no-await-in-loop -- stop guest processes before the Hub.
          await end();
        }
        await guest.remove();
      }
    },
    600000,
  );
}
