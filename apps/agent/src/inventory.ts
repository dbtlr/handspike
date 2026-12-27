import { changeTimeout, changeReply } from '@handspike/api/changes.js';
import {
  collect,
  permission,
  command,
  inventoryLimit,
  observation,
  readTimeout,
} from '@handspike/api/inventory.js';
import type { InventoryCommand } from '@handspike/api/inventory.js';
import { taskReply, taskTimeout } from '@handspike/api/tasks.js';
import type { Host } from '@loomcli/core';
import { z } from 'zod';

// The child checks its real identity before loading the trusted module. Keep the
// bundle and inputs on stdin, out of process listings. No task runs in the Agent.
const worker = `
import {userInfo} from 'node:os'
const {agent, ...task} = await Bun.stdin.json()
// A killed Agent cannot stop its worker, and the next Agent must not plan beside it.
setInterval(() => {
  try { process.kill(agent, 0) }
  catch (error) { if (error.code === 'ESRCH') process.kill(0, 'SIGKILL') }
}, 250)
const user = userInfo()
const name = Bun.spawnSync(['/usr/bin/id', '-un'])
process.env.HOME = user.homedir
if (!process.geteuid() || !name.success || name.stdout.toString().trim() !== task.authority.account || process.platform !== task.authority.os)
  throw new Error('Wrong execution identity')
const url = 'data:text/javascript;base64,' + Buffer.from(task.code).toString('base64')
const recipe = await import(url)
const result = task.task
  ? (recipe.tasks ? await recipe.tasks(task.groups,task.task) : {kind:'blocked',reason:'This recipe has no tasks export.'})
  : task.change
  ? (recipe.changes ? await recipe.changes(task.groups,task.change) : {kind:'blocked',reason:'This recipe has no changes export.'})
  : await recipe.default(task.groups)
await Bun.write(Bun.stdout, JSON.stringify(result))
// A timer from an abandoned lookup must not hold the completed reading open.
process.exit(0)
`;

function limit({ change, task }: InventoryCommand) {
  if (task) {
    return taskTimeout;
  }
  return change?.reviewed ? changeTimeout : readTimeout;
}
function expected({ change, task }: InventoryCommand) {
  if (task) {
    return taskReply;
  }
  return change ? changeReply : observation;
}

export function inventoryRunner(
  host: Pick<Host, 'platform' | 'program' | 'spawn'>,
  account: string,
  sudo: boolean,
  allowApply = false,
  allowScheduled = false,
) {
  const permit = permission.parse({
    account,
    allowApply: allowApply || undefined,
    allowScheduled: allowScheduled || undefined,
    os: host.platform,
  });
  const message = z.union([collect, command]);
  // One command at a time. A stopped one may still be ending when the next connection sends another.
  let last: Promise<unknown> = Promise.resolve();
  /** The Hub may never have saved a result it was sent, so keep it until a newer action. */
  let kept: { answer: Promise<string>; id: string } | undefined;
  function permitted({ change, task }: InventoryCommand) {
    if (change?.reviewed || task?.item || task?.schedule) {
      return allowApply && (allowScheduled || !task?.schedule);
    }
    return true;
  }
  /** An action already sent outlives its connection, so a brief loss never kills an upgrade. */
  async function run(raw: unknown, connected: AbortSignal, serving: AbortSignal = connected) {
    const task = message.parse(raw);
    if ('collect' in task) {
      return kept?.id === task.collect
        ? kept.answer
        : JSON.stringify({ id: task.collect, unknown: true });
    }
    const acts = Boolean(task.task?.item ?? task.change?.reviewed);
    const previous = last;
    const answer = (async () => {
      await previous;
      return carryOut(task, acts ? serving : connected);
    })();
    last = answer;
    if (acts) {
      kept = { answer, id: task.id };
    }
    return answer;
  }
  async function carryOut(task: InventoryCommand, signal: AbortSignal) {
    async function invoke() {
      if (
        !permitted(task) ||
        signal.aborted ||
        permit.os !== task.authority.os ||
        permit.account !== task.authority.account
      ) {
        return null;
      }
      const binary = host.program[0];
      if (!binary) {
        return null;
      }
      const runtime = [binary, '--no-install', '--no-macros', '--no-env-file', '-e', worker];
      const [program, ...args] = sudo
        ? [
            '/usr/bin/sudo',
            '-n',
            '-H',
            '-u',
            account,
            '--',
            '/usr/bin/env',
            'BUN_BE_BUN=1',
            ...runtime,
          ]
        : runtime;
      try {
        const stop = AbortSignal.any([signal, AbortSignal.timeout(limit(task) - 1000)]);
        const proc = host.spawn(program!, args, {
          cwd: '/',
          env: { BUN_BE_BUN: '1', PATH: '/usr/bin:/bin:/usr/sbin:/sbin' },
          // The recipe helper trusts this Agent's own permission, never the Hub's claim.
          input: JSON.stringify({
            ...task,
            // The worker ends with this process. The host has no name for it.
            // eslint-disable-next-line @loomcli/host-bypass
            agent: process.pid,
            ...(task.task ? { task: { ...task.task, allowApply } } : {}),
          }),
          processGroup: true,
          signal: stop,
          stderr: 'ignore',
        });
        const result = await proc.exited;
        if (
          result.kind !== 'exited' ||
          result.code !== 0 ||
          result.stdout.bytes.length > inventoryLimit
        ) {
          return null;
        }
        return expected(task).parse(JSON.parse(result.stdout.text));
      } catch {
        return null;
      }
    }
    const result = await invoke();
    const { id, revision } = task;
    const answer = JSON.stringify({ id, result, revision });
    return Buffer.byteLength(answer) > inventoryLimit
      ? JSON.stringify({ id, result: null, revision })
      : answer;
  }
  return { permit, run };
}
export type InventoryRunner = ReturnType<typeof inventoryRunner>;
