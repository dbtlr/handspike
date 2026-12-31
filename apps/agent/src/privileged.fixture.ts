// A stand-in for the root helper of a Node: the same code behind a socket, without root or systemd.
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
// eslint-disable-next-line @loomcli/host-bypass -- The stand-in owns its files as the test's account.
import { userInfo } from 'node:os';
import { join } from 'node:path';

import { buildRecipe } from '@handspike/hub/src/fleet.js';
import { bundleDigest } from '@handspike/service/bundle-digest.js';
import { runTask } from '@handspike/service/operator.js';
import { expect, onTestFinished } from 'vite-plus/test';

import { approve } from './approvals.js';
import type { PrivilegedPaths } from './approvals.js';
import { changeSetup } from './loopback.fixture.js';
import { answerPrivileged } from './privileged.js';

export function privilegedNode(dir: string): PrivilegedPaths {
  return {
    approvals: join(dir, 'etc/approvals.json'),
    held: join(dir, 'held'),
    owner: userInfo().uid,
    socket: join(dir, 's'),
  };
}

const CONFIRM = `,
 async confirm(lost){
  const done=readFileSync(LOG,'utf8')
  return lost.filter(s=>done.includes(s.action+' '+s.key+' ')).map(s=>({key:s.key,after:'seen',state:s.reason}))
 }`;

/**
 * A stand-in for the control group of the helper's service unit, which the kernel keeps. `add` puts
 * a program in it, and it lists a program for as long as that runs.
 */
export function serviceUnit(dir: string) {
  const unit = join(dir, 'unit');
  mkdirSync(unit);
  const pids = new Set<number>();
  const list = () => {
    for (const pid of pids) {
      try {
        // eslint-disable-next-line @loomcli/host-bypass -- The kernel would do this.
        process.kill(pid, 0);
      } catch {
        pids.delete(pid);
      }
    }
    // In one step, because a reader must not find the file empty.
    writeFileSync(join(unit, 'next'), [...pids].map((pid) => `${pid}\n`).join(''));
    renameSync(join(unit, 'next'), join(unit, 'cgroup.procs'));
  };
  list();
  const timer = setInterval(list, 20);
  /** Start a program that ignores the request to stop. */
  const stubborn = async () => {
    const script = 'trap "" TERM; echo ready; while :; do sleep 0.05; done';
    const child = Bun.spawn(['/bin/sh', '-c', script], { stdout: 'pipe' });
    onTestFinished(() => child.kill('SIGKILL'));
    // It must ignore the signal before anything can find it.
    await child.stdout.getReader().read();
    pids.add(child.pid);
    list();
    return child;
  };
  onTestFinished(() => clearInterval(timer));
  return { stubborn, unit };
}

/** Holds a coming call at one point until the test releases it. */
function gate() {
  const entered = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  return {
    entered: entered.promise,
    release: () => released.resolve(),
    wait: async () => {
      entered.resolve();
      await released.promise;
    },
  };
}

/**
 * `write` needs root and `note` does not. The label of the group chooses the steps. With `confirms`
 * the recipe requires exact review, and its log tells which steps are done.
 */
export async function privilegedSetup({ confirms = false } = {}) {
  const w = await changeSetup();
  const paths = privilegedNode(w.dir);
  const service = serviceUnit(w.dir);
  const log = join(w.dir, 'log');
  const go = join(w.dir, 'go');
  const library = join(w.fleet, 'recipes/library.ts');
  writeFileSync(log, '');
  writeFileSync(library, "export const text='one'");
  const [inventory] = w.sourceText.split('\nimport {defineChanges}');
  writeFileSync(
    w.source,
    `${inventory}
import {defineChanges} from '@handspike/api/recipe.js'
import {text} from './library.js'
import {appendFileSync,existsSync,readFileSync} from 'node:fs'
export const changes=defineChanges({
 input:z.strictObject({label:z.string()}), state:z.string(),
 async plan({groups,managed}){
  const label=groups.common?.label??'none'
  const ordered=steps=>existsSync(${JSON.stringify(join(w.dir, 'turned'))})?steps.reverse():steps
  const done=k=>existsSync(${JSON.stringify(join(w.dir, 'done-'))}+k)
  const step=(key,action,extra={})=>done(key)?{key,before:null,action:null,reason:label}:({key,before:managed[key]??null,action:managed[key]===label?null:action,reason:label,...(managed[key]===label?{}:extra)})
  return ordered([step('a','write',{privileged:true}),...(label.startsWith('mixed')||existsSync(${JSON.stringify(join(w.dir, 'joined'))})?[step('b','note')]:label.startsWith('both')?[step('b','write',{privileged:true})]:[])])
 },
 async apply(step){
  appendFileSync(${JSON.stringify(log)},step.action+' '+step.key+' '+text+'\\n')
  if(step.reason==='dies') process.exit(1)
  while(step.reason.endsWith('wait')&&!existsSync(${JSON.stringify(go)})) await Bun.sleep(20)
  return {outcome:'verified',state:step.reason,after:text}
 }${confirms ? CONFIRM.replace('LOG', JSON.stringify(log)) : ''}
})`,
  );
  // Without real accounts: run the switched command as it is, and let `id` name another account.
  const host: typeof w.host = {
    ...w.host,
    spawn: (name, args, options) => {
      if (name === '/usr/bin/sudo') {
        const [program, ...rest] = args.slice(args.indexOf('--') + 1);
        return w.host.spawn(program!, rest, options);
      }
      return name === '/usr/bin/id'
        ? w.host.spawn('/bin/echo', ['4242'], options)
        : w.host.spawn(name, args, options);
    },
  };
  let start: ReturnType<typeof gate> | undefined;
  const requests: Promise<unknown>[] = [];
  let ending = new AbortController();
  const server = createServer({ allowHalfOpen: true }, (peer) => {
    const chunks: Buffer[] = [];
    peer.on('data', (chunk: Buffer) => chunks.push(chunk));
    // The Agent may be gone when the answer is ready.
    peer.on('error', () => {});
    peer.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const held = start;
      start = undefined;
      const work = (async () => {
        await held?.wait();
        const answer = await answerPrivileged(
          host,
          { account: w.account, graceMs: 300, paths, unit: service.unit },
          raw,
          ending.signal,
        ).catch(() => '');
        peer.end(answer);
      })();
      requests.push(work);
    });
  });
  const listening = Promise.withResolvers<unknown>();
  server.listen(paths.socket, () => listening.resolve(undefined));
  await listening.promise;
  chmodSync(paths.socket, 0o600);
  onTestFinished(() => {
    ending.abort();
    server.close();
  });
  const last = join(paths.held, 'last.json');
  const digestNow = async () => bundleDigest(await buildRecipe(w, 'sample'));
  return {
    ...w,
    /** The planner also proposes `note`, while the other step stays as it was. */
    addNote: () => writeFileSync(join(w.dir, 'joined'), ''),
    allow: async (...actions: string[]) =>
      approve(paths, 'sample', { actions, bundle: await digestNow(), tasks: [] }),
    /** Also let these tasks use the actions without a review. */
    allowTasks: async (actions: string[], tasks: string[]) =>
      approve(paths, 'sample', { actions, bundle: await digestNow(), tasks }),
    connectAgent: async ({ shared = false, sudo = true } = {}) => {
      const own: typeof host = {
        ...host,
        spawn: (name, args, options) =>
          name === '/usr/bin/id'
            ? w.host.spawn('/bin/echo', [String(paths.owner)], options)
            : host.spawn(name, args, options),
      };
      return w.connect(true, true, false, { host: shared ? own : host, paths, sudo });
    },
    /** The helper stops in the middle of a change and leaves no result, as in a power failure. */
    crash: async () => {
      ending.abort();
      ending = new AbortController();
      await expect.poll(() => existsSync(last)).toBe(true);
      rmSync(last);
    },
    digestNow,
    /** The planner sees that nothing is left to do for this item. */
    finish: (key: string) => writeFileSync(join(w.dir, `done-${key}`), ''),
    go: () => writeFileSync(go, ''),
    /** How many requests reached the helper. */
    helperAsked: () => requests.length,
    /** No request is left in the helper. */
    helperIdle: async () => Promise.all(requests),
    /** The steps no longer show the label. */
    hideLabel: () =>
      writeFileSync(
        w.source,
        readFileSync(w.source, 'utf8').replace('reason:label,', "reason:'fixed',"),
      ),
    /** The socket of the helper is gone, until the answer is called. */
    hideSocket: () => {
      renameSync(paths.socket, `${paths.socket}.away`);
      return () => renameSync(`${paths.socket}.away`, paths.socket);
    },
    /** The process of the helper has the next request, but has not come to run yet. */
    holdHelper: () => (start = gate()),
    /** The next account lookup hangs, after `skip` others. An apply asks once in the Agent first. */
    holdLookup: (skip = 0) => {
      const held = gate();
      const { spawn } = host;
      let seen = 0;
      host.spawn = (name, args, options) => {
        const child = spawn(name, args, options);
        if (name !== '/usr/bin/id' || seen++ !== skip) {
          return child;
        }
        host.spawn = spawn;
        const late = async () => {
          await held.wait();
          return child.exited;
        };
        return { ...child, exited: late() };
      };
      return held;
    },
    label: (label: string) => {
      w.config.recipes.sample.groups.common.input.label = label;
      w.save();
    },
    library: (text: string) => writeFileSync(library, `export const text='${text}'`),
    log: () => readFileSync(log, 'utf8').trim().split('\n').filter(Boolean),
    /** No step of the recipe needs root. */
    ordinary: () =>
      writeFileSync(w.source, readFileSync(w.source, 'utf8').replaceAll('{privileged:true}', '{}')),
    paths,
    privilegedHost: host,
    saved: () => existsSync(last),
    service,
    /** The recipe carries out its steps as one transaction and reports the time it was given. */
    tellsTime: () =>
      writeFileSync(
        w.source,
        readFileSync(w.source, 'utf8').replace(
          'async apply(step){',
          `async applyAll(steps,_,time){ return {kind:'applied',results:steps.map(({key})=>({key,outcome:'verified',state:'x',after:time.startWithin}))} },
 async unused(step){`,
        ),
      ),
    /** The planner lists the same steps in the opposite order. */
    turn: () => writeFileSync(join(w.dir, 'turned'), ''),
  };
}

/**
 * A recipe with the task `update`. Its planner reads one line per item, `key action`, and an action
 * with a final `!` needs root. `quiet` in place of an action leaves nothing to do. The task `look`
 * inspects.
 */
export async function privilegedTaskSetup() {
  const w = await privilegedSetup();
  const script = join(w.dir, 'items');
  const items = (...lines: string[]) => writeFileSync(script, lines.join('\n'));
  items('a upgrade!');
  writeFileSync(
    w.source,
    `${readFileSync(w.source, 'utf8')}
import {defineTasks} from '@handspike/api/recipe.js'
const note=text=>appendFileSync(${JSON.stringify(join(w.dir, 'log'))},text+'\\n')
export const tasks=defineTasks({
 input:z.strictObject({label:z.string()}), state:z.string(), settings:z.strictObject({}),
 tasks:{
  update:{ input:z.strictObject({}),
   plan:async()=>readFileSync(${JSON.stringify(script)},'utf8').split('\\n').map(line=>{
    const [key,action]=line.split(' ')
    return action==='quiet'?{key,action:null,before:'new',reason:'done'}
     :{key,action:action.replace('!',''),before:'old',proposed:'new',reason:'offered',...(action.endsWith('!')?{privileged:true}:{})}
   }),
   async apply(item,context,input,{startWithin}){
    note(item.action+' '+item.key)
    while(item.action==='wait'&&!existsSync(${JSON.stringify(join(w.dir, 'go'))})) await Bun.sleep(20)
    return {outcome:'verified',after:{startWithin}}
   }},
  look:{ input:z.strictObject({}), async inspect(){ note('look'); return {} } }
 }})`,
  );
  const run = async (preview = false) =>
    (await runTask(w.state, 'sample', { input: {}, preview, task: 'update' })).entries[0]!;
  const last = async () => (await w.history()).entries.findLast((e) => e.kind === 'run');
  /** The last run once it is no longer owed. */
  const ended = async () => {
    await expect.poll(async () => (await last())?.outcome, { timeout: 15_000 }).not.toBe('owed');
    return (await last())!;
  };
  return { ...w, ended, items, last, run };
}

/** Make the folder of the approval list, as `approve` does on a new Node. */
export const makeList = (paths: PrivilegedPaths, text: string) => {
  mkdirSync(join(paths.approvals, '..'), { mode: 0o755, recursive: true });
  writeFileSync(paths.approvals, text, { mode: 0o644 });
};
