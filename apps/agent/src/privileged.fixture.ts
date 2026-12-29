// A stand-in for the root helper of a Node: the same code behind a socket, without root or systemd.
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
// eslint-disable-next-line @loomcli/host-bypass -- The stand-in owns its files as the test's account.
import { userInfo } from 'node:os';
import { join } from 'node:path';

import { buildRecipe } from '@handspike/hub/src/fleet.js';
import { bundleDigest } from '@handspike/service/bundle-digest.js';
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
 * `write` needs root and `note` does not. The label of the group chooses the steps. With `confirms`
 * the recipe requires exact review, and its log tells which steps are done.
 */
export async function privilegedSetup({ confirms = false } = {}) {
  const w = await changeSetup();
  const paths = privilegedNode(w.dir);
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
  const done=k=>existsSync(${JSON.stringify(join(w.dir, 'done-'))}+k)
  const step=(key,action,extra={})=>done(key)?{key,before:null,action:null,reason:label}:({key,before:managed[key]??null,action:managed[key]===label?null:action,reason:label,...(managed[key]===label?{}:extra)})
  return [step('a','write',{privileged:true}),...(label.startsWith('mixed')||existsSync(${JSON.stringify(join(w.dir, 'joined'))})?[step('b','note')]:label.startsWith('both')?[step('b','write',{privileged:true})]:[])]
 },
 async apply(step){
  appendFileSync(${JSON.stringify(log)},step.action+' '+step.key+' '+text+'\\n')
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
  let ending = new AbortController();
  const server = createServer({ allowHalfOpen: true }, (peer) => {
    const chunks: Buffer[] = [];
    peer.on('data', (chunk: Buffer) => chunks.push(chunk));
    // The Agent may be gone when the answer is ready.
    peer.on('error', () => {});
    peer.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      void (async () => {
        const answer = await answerPrivileged(
          host,
          { account: w.account, paths },
          raw,
          ending.signal,
        ).catch(() => '');
        peer.end(answer);
      })();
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
      approve(paths, 'sample', { actions, bundle: await digestNow() }),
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
    /** The steps no longer show the label. */
    hideLabel: () =>
      writeFileSync(
        w.source,
        readFileSync(w.source, 'utf8').replace('reason:label,', "reason:'fixed',"),
      ),
    label: (label: string) => {
      w.config.recipes.sample.groups.common.input.label = label;
      w.save();
    },
    library: (text: string) => writeFileSync(library, `export const text='${text}'`),
    log: () => readFileSync(log, 'utf8').trim().split('\n').filter(Boolean),
    paths,
    privilegedHost: host,
    saved: () => existsSync(last),
  };
}

/** Make the folder of the approval list, as `approve` does on a new Node. */
export const makeList = (paths: PrivilegedPaths, text: string) => {
  mkdirSync(join(paths.approvals, '..'), { mode: 0o755, recursive: true });
  writeFileSync(paths.approvals, text, { mode: 0o644 });
};
