// Real machines of the test rig with the Agent and its root helper, as docs/privileged.md installs them.
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { askpassEnv, down, sshArgs, up } from '@handspike/test-rig';
import type { Machine, Rig } from '@handspike/test-rig';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { processHandle } from '@loomcli/core';
import { expect, onTestFinished } from 'vite-plus/test';

const units = resolve(import.meta.dirname, '../systemd');

export async function run(command: string[], input: string | Uint8Array = '', env = {}) {
  const child = Bun.spawn(command, {
    cwd: resolve(import.meta.dirname, '..'),
    env: { ...processHandle().env, ...env },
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
export function guest(rig: Rig, machine: Machine) {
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
  /** Install the Agent as a service of an account of its own, for recipes that run as `builder`. */
  const install = async (
    { flags = '--allow-apply', hub, pair }: { flags?: string; hub: string; pair: string },
    binary: Uint8Array,
  ) => {
    const { port } = new URL(hub);
    const login = ssh.at(-1)!;
    const forward = ['-N', '-R', `${port}:127.0.0.1:${port}`, '-o', 'ExitOnForwardFailure=yes'];
    const tunnel = Bun.spawn([...ssh.slice(0, -1), ...forward, login], {
      env: { ...processHandle().env, ...askpassEnv(machine) },
      stderr: 'ignore',
      stdin: 'ignore',
      stdout: 'ignore',
    });
    onTestFinished(() => tunnel.kill());
    await send('cat > agent', binary);
    await send('cat > pair.json', readFileSync(pair));
    for (const unit of ['handspike-privileged.socket', 'handspike-privileged@.service']) {
      // eslint-disable-next-line no-await-in-loop
      await send(`cat > ${unit}`, readFileSync(join(units, unit)));
    }
    const serve = `/usr/local/bin/handspike-agent serve --pairing /home/handspike/pair.json --inventory-as builder --inventory-sudo ${flags}`;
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
  };
  return { as, install, must, send };
}

/** Build the Agent, start both Linux test machines, and prove something with the two together. */
export async function withGuests(use: (rig: Rig, binary: Uint8Array) => Promise<void>) {
  const stateDir = makeScratchDirectory('agent-rig');
  const binary = join(makeScratchDirectory('agent-binary'), 'handspike-agent');
  const [rig, built] = await Promise.all([
    up({ only: ['linux', 'ubuntu'], stateDir }),
    run(['bunx', 'loom', 'build', '--target', 'bun-linux-arm64', '--out', binary]),
  ]);
  try {
    expect(built.code, built.text).toBe(0);
    await use(rig, readFileSync(binary));
  } finally {
    await down({ stateDir });
  }
}

/** Prove something on each of the two machines, side by side. */
export async function onGuests(
  prove: (rig: Rig, machine: Machine, binary: Uint8Array) => Promise<void>,
) {
  await withGuests(async (rig, binary) => {
    const proofs = rig.machines.map(async (machine) => prove(rig, machine, binary));
    const ended = await Promise.allSettled(proofs);
    expect(ended.flatMap((r) => (r.status === 'rejected' ? [Bun.inspect(r.reason)] : []))).toEqual(
      [],
    );
  });
}
