// The operator guide docs/privileged.md, followed on real machines with real systemd, sudo and root.
import { cpSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { buildRecipe } from '@handspike/hub/src/fleet.js';
import { startHub } from '@handspike/hub/src/hub.js';
import {
  applyPlan,
  planChanges,
  readHistory,
  readInventory,
  readStatus,
  request,
  runTask,
} from '@handspike/service/operator.js';
import type { Machine, Rig } from '@handspike/test-rig';
import { runOpenssl } from '@handspike/testing/openssl.js';
import { expect, onTestFinished, test } from 'vite-plus/test';
import { z } from 'zod';

import { example, workspace } from './loopback.fixture.js';
import { guest, onGuests, run } from './rig.fixture.js';

// Starts real virtual machines, so it runs only when asked, on an idle rig: HANDSPIKE_RIG=1.
const enabled = process.env.HANDSPIKE_RIG === '1';
const root = resolve(import.meta.dirname, '../../..');
const socket = '/run/handspike-privileged.sock';

// `write` needs root. It proves who ran it. With the label `wait` it lasts until /run/go exists, with
// `daemon` it leaves a program that holds the output open, and with `big` it has a large result. With
// `session` and `stubborn` it waits for a program in a session of its own, as dpkg has. The second
// program ignores the request to stop. The task `touch` writes each name as an item, and only `plain`
// needs no root. `wait` lasts until /run/task-go exists, and `leave` leaves a program behind.
const recipe = `${example.split('export default')[0]!}
import {defineChanges,defineTasks} from '@handspike/api/recipe.js'
import {text} from './library.js'
import {appendFileSync,existsSync,mkdirSync} from 'node:fs'
import {spawn} from 'node:child_process'
export default defineInventory({
 input:z.strictObject({label:z.string()}), row:z.strictObject({key:z.string(),uid:z.number()}),
 run: async()=>({coverage:'complete',observedAt:new Date().toISOString(),rows:[{key:'inventory',uid:process.geteuid()}]})
})
export const changes=defineChanges({
 input:z.strictObject({label:z.string()}), state:z.string(),
 async plan({groups,managed}){
  const label=groups.common.label, same=managed.a===label
  return [{key:'a',before:managed.a??null,action:same?null:'write',reason:label,...(same?{}:{privileged:true})}]
 },
 async apply(step){
  mkdirSync('/var/lib/handspike-proof',{recursive:true})
  appendFileSync('/var/lib/handspike-proof/log',step.reason+' '+text+' uid='+process.geteuid()+'\\n')
  if(step.reason==='daemon') spawn('/bin/sh',['-c','exec sleep 900'],{stdio:'inherit',detached:true}).unref()
  if(step.reason==='session'||step.reason==='stubborn') await new Promise(done=>spawn('/bin/sh',['-c',(step.reason==='stubborn'?'trap "" TERM; ':'')+'while :; do sleep 0.2; done # own-session'],{stdio:'ignore',detached:true}).on('exit',done))
  if(step.reason==='big') return {outcome:'verified',state:'big',after:Array.from({length:300000},()=>1)}
  while(step.reason==='wait'&&!existsSync('/run/go')) await Bun.sleep(50)
  return {outcome:'verified',state:step.reason,after:{text,uid:process.geteuid()}}
 }
})
export const tasks=defineTasks({
 input:z.strictObject({label:z.string()}), state:z.string(), settings:z.strictObject({}),
 tasks:{touch:{
  input:z.strictObject({names:z.array(z.string())}),
  plan:async(_,{names})=>names.map(key=>({key,action:'write',before:null,reason:'task',...(key==='plain'?{}:{privileged:true})})),
  async apply({key}){
   const uid=process.geteuid()
   if(uid===0) appendFileSync('/var/lib/handspike-proof/log','task-'+key+' uid='+uid+'\\n')
   if(key==='leave') spawn('/bin/sh',['-c','trap "" TERM; sleep 4 # left-by-task'],{stdio:'ignore',detached:true}).unref()
   while(key==='wait'&&!existsSync('/run/task-go')) await Bun.sleep(50)
   return {outcome:'verified',after:uid}
  }
 }}
})`;
// An ordinary recipe without a marked step.
const ordinary = `${example}
import {defineChanges} from '@handspike/api/recipe.js'
export const changes=defineChanges({
 input:z.strictObject({label:z.string()}), state:z.string(),
 async plan({managed}){ return [{key:'a',before:null,action:managed.a?null:'touch',reason:'ordinary'}] },
 async apply(){ await Bun.write(process.env.HOME+'/ordinary','x'); return {outcome:'verified',state:'x',after:process.geteuid()} }
})`;

async function hubFor(machine: Machine) {
  const w = workspace();
  const recipes = join(w.fleet, 'recipes');
  cpSync(join(root, 'examples/inventory/recipes'), recipes, { recursive: true });
  writeFileSync(w.source, recipe);
  writeFileSync(join(recipes, 'library.ts'), "export const text='one'");
  writeFileSync(join(recipes, 'ordinary.ts'), ordinary);
  const config = {
    nodes: { 'node-a': { account: 'builder', os: 'linux', tags: [] } },
    recipes: {
      apt: { groups: { base: { input: { packages: ['bash'] } } } },
      homebrew: { groups: { base: { input: { formulae: ['gh'] } } } },
      ordinary: { groups: { common: { input: { label: 'x' } } } },
      sample: { groups: { common: { input: { label: 'alpha' } } } },
    },
  };
  const label = (value: string) => {
    config.recipes.sample.groups.common.input.label = value;
    writeFileSync(join(w.fleet, 'fleet.json'), JSON.stringify(config));
  };
  label('alpha');
  const hub = await startHub(w.state, '127.0.0.1:0', runOpenssl, () => {}, w);
  onTestFinished(async () => hub.stop());
  await request(w.state, 'node-a');
  const plan = async (name = 'sample') => (await planChanges(w.state, name)).entries[0]!;
  const attempts = async () =>
    (await readHistory(w.state, 'sample')).entries.filter((e) => e.kind === 'apply');
  return {
    ...w,
    apply: async (name = 'sample') => applyPlan(w.state, name, (await plan(name)).planId!),
    attempts,
    /** What the operator reads on a trusted machine. */
    digest: async () => {
      const main = resolve(import.meta.dirname, '../../hub/src/main.ts');
      const { text } = await run([process.execPath, main, 'bundle', 'sample', '--fleet', w.fleet]);
      return z.object({ bundle: z.string() }).parse(JSON.parse(text)).bundle;
    },
    inventory: async (name: string) => (await readInventory(w.state, name, true)).entries[0]!,
    label,
    library: (text: string) =>
      writeFileSync(join(recipes, 'library.ts'), `export const text='${text}'`),
    origin: hub.origin,
    plan,
    runs: async () =>
      (await readHistory(w.state, 'sample')).entries.filter((e) => e.kind === 'run'),
    status: async (wanted: string) =>
      expect
        .poll(async () => (await readStatus(w.state))[0]?.status, { timeout: 40_000 })
        .toBe(wanted),
    touch: async (names: string[], preview = false) =>
      (await runTask(w.state, 'sample', { input: { names }, preview, task: 'touch' })).entries[0]!,
    who: machine.kind,
  };
}

async function prove(rig: Rig, machine: Machine, binary: Uint8Array) {
  const { as, install, must, send } = guest(rig, machine);
  const hub = await hubFor(machine);
  const note = (text: string) => process.stderr.write(`${hub.who}: ${text}\n`);
  await install({ hub: hub.origin, pair: join(hub.state, 'pairings/node-a.json') }, binary);
  await hub.status('connected');
  const log = async () => must('cat /var/lib/handspike-proof/log 2>/dev/null || true');
  const uid = Number(await must('id -u builder'));

  // Inventory, previews and the shipped recipes stay under the recipe account.
  expect((await hub.inventory('sample')).lastComplete?.rows).toEqual([{ key: 'inventory', uid }]);
  expect((await hub.inventory('apt')).latest?.outcome).toBe('complete');
  expect((await hub.inventory('homebrew')).latest).toMatchObject({ outcome: 'partial' });
  // A new guest has no package indexes. The recipe itself says so, which proves that it ran.
  expect((await hub.plan('apt')).reason).toMatch(/indexes are missing/u);
  expect(await hub.apply('ordinary')).toMatchObject({
    outcome: 'verified',
    steps: [{ after: uid }],
  });
  note('existing recipes run as the recipe account');

  // Nothing is approved yet.
  const digest = await hub.digest();
  const unapproved = await hub.plan();
  expect(unapproved).toMatchObject({ planId: null, steps: [{ privileged: true }] });
  expect(unapproved.reason).toContain(digest);

  // No account but the Agent's reaches the helper, and none but root can approve.
  const client = `const s=require("net").connect("${socket}",()=>{console.log("REACHED");process.exit()});s.on("error",e=>{console.log(e.code);process.exit()})`;
  await must(`cat > /srv/client.js <<'JS'\n${client}\nJS\nchmod 644 /srv/client.js`);
  const reach = 'cd /; BUN_BE_BUN=1 /usr/local/bin/handspike-agent /srv/client.js';
  await must(
    `sed 's/console.log("REACHED");process.exit()/s.end(require("fs").readFileSync("\\/srv\\/forged.json"))/' /srv/client.js > /srv/ask.js; echo 's.on("data",d=>process.stdout.write(d));' >> /srv/ask.js; chmod 644 /srv/ask.js`,
  );
  const approval = `/usr/local/bin/handspike-agent approve sample --bundle ${digest} --action write`;
  for (const account of ['builder', 'other']) {
    // eslint-disable-next-line no-await-in-loop
    expect((await as(account, reach)).text).toBe('EACCES');
    // eslint-disable-next-line no-await-in-loop
    expect((await as(account, 'sudo -n /usr/bin/id')).code).not.toBe(0);
  }
  for (const account of ['builder', 'handspike']) {
    // eslint-disable-next-line no-await-in-loop
    expect((await as(account, approval)).text).toContain('Run this with sudo');
    const byHand = 'echo {} | /usr/local/bin/handspike-agent privileged --inventory-as builder';
    // eslint-disable-next-line no-await-in-loop
    expect((await as(account, byHand)).text).toContain('runs as root');
  }
  expect((await as('handspike', 'sudo -n /usr/bin/id')).code).not.toBe(0);
  expect((await as('handspike', reach)).text).toBe('REACHED');
  expect(await log()).toBe('');
  note('other accounts, and an unapproved Node, are refused');

  // Approved: the change runs as root, and an edited input needs no new approval.
  const { planId } = await (async () => {
    await must(approval);
    return hub.plan();
  })();
  hub.label('beta');
  expect((await applyPlan(hub.state, 'sample', planId!)).outcome).toBe('stale');
  expect(await hub.apply()).toMatchObject({
    outcome: 'verified',
    steps: [{ after: { text: 'one', uid: 0 } }],
  });
  expect(await log()).toBe('beta one uid=0');
  expect(await must('stat -c %U /var/lib/handspike-proof/log')).toBe('root');
  note('the approved change ran as root after an input-only edit');

  // A changed dependency, for work that was owed while the Agent was away.
  hub.label('gamma');
  const owed = (await hub.plan()).planId!;
  await must('systemctl stop handspike-agent');
  await hub.status('disconnected');
  expect((await applyPlan(hub.state, 'sample', owed)).outcome).toBe('owed');
  hub.library('two');
  await must('systemctl start handspike-agent');
  await expect
    .poll(async () => (await hub.attempts()).at(-1)?.outcome, { timeout: 60_000 })
    .toBe('refused');
  const changed = await hub.digest();
  expect(changed).not.toBe(digest);
  expect((await hub.attempts()).at(-1)?.reason).toContain(changed);
  expect(await hub.plan()).toMatchObject({ planId: null });
  expect(await log()).toBe('beta one uid=0');
  note('a changed dependency was refused after the reconnect');

  // An Agent restart during the change.
  await must(approval.replace(digest, changed));
  hub.label('wait');
  const applying = hub.apply();
  await expect.poll(log, { timeout: 20_000 }).toContain('wait two uid=0');
  await must('systemctl restart handspike-agent');
  expect((await applying).outcome).toBe('owed');
  await hub.status('connected');
  const active =
    "systemctl list-units --plain --no-legend 'handspike-privileged@*' | grep -c running";
  expect(await must(active)).not.toBe('0');
  await must('touch /run/go');
  await expect
    .poll(async () => (await hub.attempts()).at(-1), { timeout: 60_000 })
    .toMatchObject({ outcome: 'verified', steps: [{ after: { text: 'two', uid: 0 } }] });
  expect(await log()).toBe('beta one uid=0\nwait two uid=0');
  note('a change outlived the restarted Agent and ran once');

  // Withdrawal between the review and the apply, then a closed path.
  hub.label('delta');
  const reviewed = (await hub.plan()).planId!;
  await must('/usr/local/bin/handspike-agent withdraw sample');
  expect(await applyPlan(hub.state, 'sample', reviewed)).toMatchObject({
    outcome: 'refused',
    reason: expect.stringContaining('has not approved'),
  });
  await must(approval.replace(digest, changed));
  expect((await hub.plan()).planId).not.toBeNull();
  await must('systemctl disable --now handspike-privileged.socket');
  expect(await hub.plan()).toMatchObject({
    planId: null,
    reason: expect.stringContaining('no root helper'),
  });
  expect(await log()).toBe('beta one uid=0\nwait two uid=0');
  note('withdrawal and a closed socket were refused');

  // A socket that root gave to the recipe account by mistake. The request names whom it likes.
  const dropIn = async (unit: string, text: string) =>
    must(`mkdir -p /etc/systemd/system/${unit}.d
printf '${text}' > /etc/systemd/system/${unit}.d/test.conf; systemctl daemon-reload`);
  await dropIn('handspike-privileged.socket', String.raw`[Socket]\nSocketUser=builder\n`);
  await must('systemctl restart handspike-privileged.socket');
  const code = await buildRecipe(hub, 'sample');
  const step = { action: 'write', before: null, key: 'a', privileged: true, reason: 'forged' };
  for (const account of ['builder', 'other', 'nobody']) {
    const forged = {
      authority: { account, os: 'linux' },
      change: { handBack: false, managed: {}, reviewed: [step] },
      code,
      deadline: 1e12,
      groups: { common: { label: 'forged' } },
      id: crypto.randomUUID(),
      revision: 'r',
    };
    // eslint-disable-next-line no-await-in-loop
    await send('cat > forged.json', JSON.stringify(forged));
    // eslint-disable-next-line no-await-in-loop
    await must('install -m 644 /home/user/forged.json /srv/forged.json');
    // eslint-disable-next-line no-await-in-loop
    const { text } = await as('builder', reach.replace('client', 'ask'));
    expect(text).toContain('"kind":"blocked"');
  }
  expect(await log()).not.toContain('forged');
  await must(
    'rm -r /etc/systemd/system/handspike-privileged.socket.d; systemctl daemon-reload; systemctl restart handspike-privileged.socket',
  );
  note('the recipe account got no root through a socket of its own');

  // A large result, and a change that ended while a program of it holds the helper open.
  hub.label('big');
  const big = await hub.apply();
  expect(big.outcome).toBe('verified');
  expect(big.steps[0]?.after).toHaveLength(300_000);
  const limit = "systemctl show -p RuntimeMaxUSec 'handspike-privileged@x.service'";
  expect(await must(limit)).toBe('RuntimeMaxUSec=46min 30s');
  await dropIn('handspike-privileged@.service', String.raw`[Service]\nRuntimeMaxSec=4\n`);
  hub.label('daemon');
  expect((await hub.apply()).outcome).toBe('verified');
  expect(await must('pgrep -fc "^sleep 900" || true')).toBe('0');
  hub.label('last');
  expect((await hub.apply()).outcome).toBe('verified');
  note('a large result arrived, and a held helper ended at its limit');

  /** Ask the helper from the account of the Agent, with this many seconds left to start. */
  const direct = async (label: string, seconds: number) => {
    const request_ = {
      authority: { account: 'builder', os: 'linux' },
      change: { handBack: false, managed: {}, reviewed: [{ ...step, reason: label }] },
      code: await buildRecipe(hub, 'sample'),
      deadline: 'DEADLINE',
      groups: { common: { label } },
      id: crypto.randomUUID(),
      revision: 'r',
    };
    await send('cat > forged.json', JSON.stringify(request_));
    // In one login, because a slow one would use up the time.
    return must(`python3 - <<'PY'
up = float(open('/proc/uptime').read().split()[0])
text = open('/home/user/forged.json').read().replace('"DEADLINE"', str(up + ${seconds}))
open('/srv/forged.json', 'w').write(text)
PY
chmod 644 /srv/forged.json; cd /; runuser -u handspike -- bash -c '${reach.replace('client', 'ask')}'`);
  };
  // A helper that is told to stop ends every program of its change before it answers.
  const helper = (signal: string) =>
    must(`systemctl kill --kill-whom=main --signal=${signal} 'handspike-privileged@*'`);
  const programs = async () => must('pgrep -fc "[o]wn-session" || true');
  await dropIn('handspike-privileged@.service', String.raw`[Service]\nTimeoutStopSec=8\n`);
  hub.label('session');
  const stopping = hub.apply();
  await expect.poll(programs, { timeout: 20_000 }).toBe('1');
  await helper('SIGTERM');
  expect((await stopping).outcome).toBe('uncertain');
  expect(await programs()).toBe('0');
  // A helper that is killed cannot. systemd ends them later, and until then no change starts and
  // the Agent has no answer.
  hub.label('stubborn');
  const orphaned = hub.apply();
  await expect.poll(programs, { timeout: 20_000 }).toBe('1');
  await helper('SIGKILL');
  expect(await direct('beside', 60)).toContain('last privileged change');
  expect(await programs()).toBe('1');
  expect((await orphaned).outcome).toBe('uncertain');
  expect(await programs()).toBe('0');
  expect(await direct('alone', 60)).toContain('verified');
  expect(await log()).not.toContain('beside ');
  note('no change ran beside a program of the last one, also after its helper was killed');

  // systemd accepts a change but starts its helper late, while the Agent restarts and asks for it.
  await must(`cat > /srv/late.sh <<'SH'
if mkdir /run/late 2>/dev/null; then
  while [ ! -e /run/late-go ]; do sleep 0.1; done
fi
SH`);
  await dropIn(
    'handspike-privileged@.service',
    String.raw`[Service]\nExecStartPre=/bin/sh /srv/late.sh\n`,
  );
  hub.label('late');
  const starting = hub.apply();
  await expect
    .poll(async () => must('ls -d /run/late 2>/dev/null || true'), { timeout: 20_000 })
    .toBe('/run/late');
  await must('systemctl restart handspike-agent');
  expect((await starting).outcome).toBe('owed');
  await expect
    .poll(async () => (await hub.attempts()).at(-1)?.outcome, { timeout: 60_000 })
    .toBe('verified');
  await must('touch /run/late-go');
  // A helper that still waits is not `running`, so look for any.
  const helpers = "systemctl list-units --all --plain --no-legend 'handspike-privileged@*' | wc -l";
  await expect.poll(async () => must(helpers), { timeout: 30_000 }).toBe('0');
  expect((await log()).split('\n').filter((line) => line.startsWith('late '))).toHaveLength(1);
  note('a change whose helper started late did not run a second time');

  // The account lookup of one process hangs: of the helper, and then of the Agent.
  await must(`rm -r /etc/systemd/system/handspike-privileged@.service.d; systemctl daemon-reload
mkdir -m 777 /srv/slow; mv /usr/bin/id /usr/bin/id.real; cat > /usr/bin/id <<'SH'
#!/bin/bash
# Only the Agent and its helper ask like this. A login of root can ask for \`id -u\` too.
if [ "$1 $2" = "-u --" ] && rmdir /srv/slow/$EUID 2>/dev/null; then
  touch /srv/slow/entered
  while [ ! -e /srv/slow/go ]; do sleep 0.1; done
fi
exec -a id /usr/bin/id.real "$@"
SH
chmod 755 /usr/bin/id`);
  const slowly = async (label: string, account: string) => {
    hub.label(label);
    const id = (await hub.plan()).planId!;
    await must(
      `rm -f /srv/slow/go /srv/slow/entered; mkdir -m 777 /srv/slow/$(getent passwd ${account} | cut -d: -f3)`,
    );
    const ending = applyPlan(hub.state, 'sample', id);
    await expect.poll(async () => must('ls /srv/slow'), { timeout: 20_000 }).toBe('entered');
    return { ending, release: async () => must('touch /srv/slow/go') };
  };
  const lookup = await slowly('lookup', 'root');
  await must('systemctl restart handspike-agent');
  expect((await lookup.ending).outcome).toBe('owed');
  await hub.status('connected');
  await Bun.sleep(1500);
  expect((await hub.attempts()).at(-1)?.outcome).toBe('owed');
  await lookup.release();
  await expect
    .poll(async () => (await hub.attempts()).at(-1)?.outcome, { timeout: 60_000 })
    .toBe('verified');
  // The result of the change itself, and not of another one after a loss.
  expect((await hub.attempts()).at(-1)?.steps[0]?.reasonForOutcome).toBeUndefined();
  expect((await log()).split('\n').filter((line) => line.startsWith('lookup '))).toHaveLength(1);
  note('the next Agent waited for a change whose helper had not started it');

  // The time of a change ends while its helper still looks up the account. It gets four seconds,
  // because the whole limit is half an hour.
  await must('rm -f /srv/slow/go /srv/slow/entered; mkdir -m 777 /srv/slow/0');
  const over = direct('over', 4);
  await expect.poll(async () => must('ls /srv/slow'), { timeout: 20_000 }).toBe('entered');
  await Bun.sleep(4500);
  await must('touch /srv/slow/go');
  expect(await over).toContain('too late');
  expect(await log()).not.toContain('over ');
  note('a change whose time was over did not start');

  // A task acts without a review, so root must approve it by name.
  const taskLines = async () =>
    (await log()).split('\n').filter((line) => line.startsWith('task-'));
  const byName = {
    outcome: 'refused',
    reason: expect.stringMatching(/not for the task touch/u),
    steps: [],
  };
  expect(await hub.touch(['one', 'plain'], true)).toMatchObject(byName);
  expect(await hub.touch(['one', 'plain'])).toMatchObject(byName);
  expect(await taskLines()).toEqual([]);
  await must(`${approval.replace(digest, changed)} --task touch`);
  expect(await must('/usr/local/bin/handspike-agent approvals')).toContain('"touch"');
  expect((await hub.touch(['one', 'plain'], true)).outcome).toBe('planned');
  expect(await taskLines()).toEqual([]);
  // The program that `leave` left ignores systemd, so the next action has to wait for it.
  expect(await hub.touch(['one', 'plain', 'leave', 'after'])).toMatchObject({
    outcome: 'verified',
    steps: [{ after: 0 }, { after: uid }, { after: 0 }, { after: 0 }],
  });
  expect(await must('pgrep -fc "[l]eft-by-task" || true')).toBe('0');
  expect(await taskLines()).toEqual(['task-one uid=0', 'task-leave uid=0', 'task-after uid=0']);
  note('an approved task ran as root, and its next action waited for a program left behind');

  // An Agent restart during an action of a task, and then an approval without the task.
  const waiting = hub.touch(['wait', 'last']);
  await expect.poll(taskLines, { timeout: 20_000 }).toContain('task-wait uid=0');
  await must('systemctl restart handspike-agent');
  expect((await waiting).outcome).toBe('owed');
  await hub.status('connected');
  await must('touch /run/task-go');
  await expect
    .poll(async () => (await hub.runs()).at(-1), { timeout: 60_000 })
    .toMatchObject({ outcome: 'verified', steps: [{ after: 0 }, { after: 0 }] });
  expect((await taskLines()).filter((line) => line.startsWith('task-wait'))).toHaveLength(1);
  await must(approval.replace(digest, changed));
  expect(await hub.touch(['never'])).toMatchObject(byName);
  hub.label('reviewed');
  expect((await hub.apply()).outcome).toBe('verified');
  expect(await taskLines()).toHaveLength(5);
  note('an action of a task outlived the restarted Agent, and a new approval ended the task');

  // Approving and withdrawing at the same moment never undo each other.
  const races = await must(`A=/usr/local/bin/handspike-agent; bad=0; done=0
one=$(printf '1%.0s' $(seq 64)); two=$(printf '2%.0s' $(seq 64))
for i in $(seq 20); do
  $A withdraw two >/dev/null 2>&1 || true; $A approve one --bundle $one --action write >/dev/null
  ( $A withdraw one >/dev/null 2>&1 && echo 0 > /tmp/w || echo 1 > /tmp/w ) & ( $A approve two --bundle $two --action write >/dev/null 2>&1 && echo 0 > /tmp/a || echo 1 > /tmp/a ) & wait
  $A approvals > /tmp/l
  if [ $(cat /tmp/w) = 0 ]; then done=$((done+1)); if grep -q '"one"' /tmp/l; then bad=$((bad+1)); fi; fi
  if [ $(cat /tmp/a) = 0 ]; then done=$((done+1)); if ! grep -q '"two"' /tmp/l; then bad=$((bad+1)); fi; fi
done
echo "bad=$bad done=$done"`);
  expect(races).toMatch(/^bad=0 done=[1-9]/u);
  note(`concurrent approvals: ${races} of 40`);
}

test.runIf(enabled)(
  'an approved bundle alone can act as root on Debian and Ubuntu',
  async () => onGuests(prove),
  900_000,
);
