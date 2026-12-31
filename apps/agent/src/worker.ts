import { changeReply, changeTimeout } from '@handspike/api/changes.js';
import type { ChangeReply } from '@handspike/api/changes.js';
import { inventoryLimit, observation, readTimeout } from '@handspike/api/inventory.js';
import type { InventoryCommand, Observation } from '@handspike/api/inventory.js';
import { taskReply, taskTimeout } from '@handspike/api/tasks.js';
import type { TaskReply } from '@handspike/api/tasks.js';
import type { Host } from '@loomcli/core';

// The child checks its real identity before loading the trusted module. Keep the
// bundle and inputs on stdin, out of process listings. No task runs in the Agent.
const worker = `
import {userInfo} from 'node:os'
const {agent, privileged, startWithin, ...task} = await Bun.stdin.json()
// A killed Agent cannot stop its worker, and the next Agent must not plan beside it.
setInterval(() => {
  try { process.kill(agent, 0) }
  catch (error) { if (error.code === 'ESRCH') process.kill(0, 'SIGKILL') }
}, 250)
const user = userInfo()
const name = Bun.spawnSync(['/usr/bin/id', '-un'])
process.env.HOME = user.homedir
const own = privileged
  ? process.geteuid() === privileged.uid
  : process.geteuid() && name.success && name.stdout.toString().trim() === task.authority.account
if (!own || process.platform !== task.authority.os)
  throw new Error('Wrong execution identity')
const url = 'data:text/javascript;base64,' + Buffer.from(task.code).toString('base64')
const recipe = await import(url)
const result = task.task
  ? (recipe.tasks ? await recipe.tasks(task.groups,task.task,{startWithin}) : {kind:'blocked',reason:'This recipe has no tasks export.'})
  : task.change
  ? (recipe.changes ? await recipe.changes(task.groups,task.change,{startWithin}) : {kind:'blocked',reason:'This recipe has no changes export.'})
  : await recipe.default(task.groups)
await Bun.write(Bun.stdout, JSON.stringify(result))
// A timer from an abandoned lookup must not hold the completed reading open.
process.exit(0)
`;

export function limitOf({ change, task }: InventoryCommand) {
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

export type WorkerHost = Pick<Host, 'program' | 'spawn'>;
/** The user ID of an account on this Node. */
export async function accountId(host: WorkerHost, account: string) {
  try {
    const found = await host.spawn('/usr/bin/id', ['-u', '--', account]).exited;
    const text = found.kind === 'exited' && found.code === 0 ? found.stdout.text.trim() : '';
    return /^\d+$/u.test(text) ? Number(text) : undefined;
  } catch {
    return undefined;
  }
}
type Conditions = {
  /** Switch to this account with sudo. The worker otherwise keeps the account of this process. */
  account?: string | undefined;
  /** The root helper sets this. A request cannot. */
  privileged?: { uid: number };
  /** How long the recipe may still start a native change, in milliseconds. */
  startWithin?: number;
};

/** Load the recipe in a process of its own. Null when it gave no valid result. */
export async function runWorker(
  host: WorkerHost,
  command: InventoryCommand,
  { account, privileged, startWithin = limitOf(command) }: Conditions,
  stop: AbortSignal,
): Promise<Observation | ChangeReply | TaskReply | null> {
  const binary = host.program[0];
  if (!binary) {
    return null;
  }
  const runtime = [binary, '--no-install', '--no-macros', '--no-env-file', '-e', worker];
  const [program, ...args] = account
    ? ['/usr/bin/sudo', '-n', '-H', '-u', account, '--', '/usr/bin/env', 'BUN_BE_BUN=1', ...runtime]
    : runtime;
  try {
    const proc = host.spawn(program!, args, {
      cwd: '/',
      env: { BUN_BE_BUN: '1', PATH: '/usr/bin:/bin:/usr/sbin:/sbin' },
      input: JSON.stringify({
        ...command,
        // The worker ends with this process. The host has no name for it.
        // eslint-disable-next-line @loomcli/host-bypass
        agent: process.pid,
        privileged,
        startWithin,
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
    return expected(command).parse(JSON.parse(result.stdout.text));
  } catch {
    return null;
  }
}

/** The answer to one command, as the Hub expects it. */
export function answerTo({ id, revision }: InventoryCommand, result: unknown) {
  const answer = JSON.stringify({ id, result, revision });
  return Buffer.byteLength(answer) > inventoryLimit
    ? JSON.stringify({ id, result: null, revision })
    : answer;
}
