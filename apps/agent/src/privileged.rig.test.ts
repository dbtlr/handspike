// The operator guide docs/privileged.md, followed on real machines with real systemd, sudo and root.
import { cpSync, readFileSync, writeFileSync } from 'node:fs';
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
} from '@handspike/service/operator.js';
import { askpassEnv, down, sshArgs, up } from '@handspike/test-rig';
import type { Machine, Rig } from '@handspike/test-rig';
import { runOpenssl } from '@handspike/testing/openssl.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, onTestFinished, test } from 'vite-plus/test';
import { z } from 'zod';

import { example, workspace } from './loopback.fixture.js';

// Starts real virtual machines, so it runs only when asked, on an idle rig: HANDSPIKE_RIG=1.
const enabled = process.env.HANDSPIKE_RIG === '1';
const root = resolve(import.meta.dirname, '../../..');
const units = resolve(import.meta.dirname, '../systemd');
const socket = '/run/handspike-privileged.sock';

async function run(command: string[], input: string | Uint8Array = '', env = {}) {
  const child = Bun.spawn(command, {
    cwd: resolve(import.meta.dirname, '..'),
    env: { ...process.env, ...env },
    stderr: 'pipe',
    stdin: Buffer.from(input),
    stdout: 'pipe',
    timeout: 120_000,
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { code, text: (stdout + stderr).trim() };
}

/** Run scripts on a test machine: `send` as its administrator, `sudo` as root, `as` as an account. */
function shell(rig: Rig, machine: Machine) {
  const ssh = sshArgs(machine, rig.knownHostsFile);
  const send = async (command: string, input: string | Uint8Array = '') =>
    run([...ssh, command], input, askpassEnv(machine));
  const password = readFileSync(machine.passwordFile, 'utf8');
  const sudo = async (script: string) => {
    const name = `script-${crypto.randomUUID()}`;
    await send(`cat > ${name}`, script);
    return send(`sudo -S -p '' bash ${name}`, password);
  };
  const must = async (script: string) => {
    const { code, text } = await sudo(`set -e\n${script}`);
    expect(code, text).toBe(0);
    return text;
  };
  const as = async (account: string, script: string) =>
    sudo(`cd /; exec runuser -u ${account} -- bash -c '${script}'`);
  return { as, must, send, ssh };
}

// `write` needs root. It proves who ran it. With the label `wait` it lasts until /run/go exists, with
// `daemon` it leaves a program that holds the output open, and with `big` it has a large result.
const recipe = `${example.split('export default')[0]!}
import {defineChanges} from '@handspike/api/recipe.js'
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
  if(step.reason==='big') return {outcome:'verified',state:'big',after:Array.from({length:300000},()=>1)}
  while(step.reason==='wait'&&!existsSync('/run/go')) await Bun.sleep(50)
  return {outcome:'verified',state:step.reason,after:{text,uid:process.geteuid()}}
 }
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
    plan,
    port: new URL(hub.origin).port,
    status: async (wanted: string) =>
      expect
        .poll(async () => (await readStatus(w.state))[0]?.status, { timeout: 40_000 })
        .toBe(wanted),
    who: machine.kind,
  };
}

async function prove(rig: Rig, machine: Machine, binary: Uint8Array) {
  const { as, must, send, ssh } = shell(rig, machine);
  const hub = await hubFor(machine);
  const note = (text: string) => process.stderr.write(`${hub.who}: ${text}\n`);
  const tunnel = Bun.spawn(
    [
      ...ssh.slice(0, -1),
      '-N',
      '-R',
      `${hub.port}:127.0.0.1:${hub.port}`,
      '-o',
      'ExitOnForwardFailure=yes',
      ssh.at(-1)!,
    ],
    {
      env: { ...process.env, ...askpassEnv(machine) },
      stderr: 'ignore',
      stdin: 'ignore',
      stdout: 'ignore',
    },
  );
  onTestFinished(() => tunnel.kill());
  await send('cat > agent', binary);
  await send('cat > pair.json', readFileSync(join(hub.state, 'pairings/node-a.json')));
  for (const unit of ['handspike-privileged.socket', 'handspike-privileged@.service']) {
    // eslint-disable-next-line no-await-in-loop
    await send(`cat > ${unit}`, readFileSync(join(units, unit)));
  }
  const serve =
    '/usr/local/bin/handspike-agent serve --pairing /home/handspike/pair.json --inventory-as builder --inventory-sudo --allow-apply';
  await must(`
useradd --system --create-home handspike; useradd --create-home builder; useradd --create-home other
chmod 700 /home/handspike
install -o root -g root -m 755 /home/user/agent /usr/local/bin/handspike-agent
install -o handspike -m 600 /home/user/pair.json /home/handspike/pair.json
echo 'handspike ALL=(builder) NOPASSWD: /usr/bin/env' > /etc/sudoers.d/handspike; chmod 440 /etc/sudoers.d/handspike
install -o root -g root -m 644 /home/user/handspike-privileged* /etc/systemd/system/
sed -i s/CHANGE_ME/builder/ /etc/systemd/system/handspike-privileged@.service
printf '[Service]\\nUser=handspike\\nExecStart=${serve}\\n' > /etc/systemd/system/handspike-agent.service
systemctl daemon-reload; systemctl enable --now handspike-privileged.socket; systemctl start handspike-agent`);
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
  expect(await must(limit)).toBe('RuntimeMaxUSec=5min 5s');
  await dropIn('handspike-privileged@.service', String.raw`[Service]\nRuntimeMaxSec=4\n`);
  hub.label('daemon');
  expect((await hub.apply()).outcome).toBe('verified');
  expect(await must('pgrep -fc "^sleep 900" || true')).toBe('0');
  hub.label('last');
  expect((await hub.apply()).outcome).toBe('verified');
  note('a large result arrived, and a held helper ended at its limit');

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
if [ "$1" = -u ] && rmdir /srv/slow/$EUID 2>/dev/null; then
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

  // This takes the whole time limit of an apply, five minutes.
  const over = await slowly('over', 'handspike');
  expect((await over.ending).outcome).not.toBe('verified');
  await over.release();
  await Bun.sleep(3000);
  expect(await must(helpers)).toBe('0');
  expect(await log()).not.toContain('over ');
  note('a change whose time was over did not start');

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
  async () => {
    const stateDir = makeScratchDirectory('privileged-rig');
    const binary = join(makeScratchDirectory('privileged-agent'), 'handspike-agent');
    const [rig, built] = await Promise.all([
      up({ only: ['linux', 'ubuntu'], stateDir }),
      run(['bunx', 'loom', 'build', '--target', 'bun-linux-arm64', '--out', binary]),
    ]);
    try {
      expect(built.code, built.text).toBe(0);
      const bytes = readFileSync(binary);
      const proofs = rig.machines.map(async (machine) => prove(rig, machine, bytes));
      const ended = await Promise.allSettled(proofs);
      expect(
        ended.flatMap((r) => (r.status === 'rejected' ? [Bun.inspect(r.reason)] : [])),
      ).toEqual([]);
    } finally {
      await down({ stateDir });
    }
  },
  1_500_000,
);
