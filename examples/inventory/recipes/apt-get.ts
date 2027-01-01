import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { keepConfiguration, keepLists, plainOutput } from './apt-transaction.js';
import type { RunApt } from './apt-transaction.js';

const env = {
  // Nobody can answer a question of a package.
  DEBIAN_FRONTEND: 'noninteractive',
  HOME: '/root',
  LC_ALL: 'C',
  PATH: '/usr/sbin:/usr/bin:/sbin:/bin',
};
const options = [
  ['DPkg::Lock::Timeout', '60'],
  // Keep a configuration file that was edited on the Node.
  ['Dpkg::Options::', '--force-confdef'],
  ['Dpkg::Options::', '--force-confold'],
].flatMap(([name, value]) => ['-o', `${name}=${value}`]);

/**
 * For a run that uninstalls. A package can become protected after the review while its name and its
 * version stay the same, so apt must refuse it also on a Node that lets it remove such packages.
 */
const keepProtected = ['allow-remove-essential', 'Force-Yes'].flatMap((name) => [
  '-o',
  `APT::Get::${name}=false`,
]);

/**
 * Apt runs this under its lock, with its final list on stdin, and goes on only if it succeeds. So
 * everything but a clear `yes` is a refusal, also a second call and the end of this process.
 */
const checkScript = `#!/bin/sh
cd "\${0%/*}" || exit 1
[ ! -e list ] || exit 1
cat > list.part && mv list.part list || exit 1
while [ ! -e answer ]; do
  kill -0 ${process.pid} 2>/dev/null || exit 1
  sleep 0.1
done
[ "$(cat answer)" = yes ]
`;

/** The hooks that this Node already has for the list of packages, such as dpkg-preconfigure. */
function ownHooks() {
  const { exitCode, stdout } = Bun.spawnSync(
    [
      'apt-config',
      'dump',
      '--format',
      '%v%n',
      'DPkg::Pre-Install-Pkgs',
      // Settings for apt-get alone, which it adds to the others.
      'Binary::apt-get::DPkg::Pre-Install-Pkgs',
    ],
    { cwd: '/', env, stderr: 'ignore' },
  );
  if (exitCode !== 0) {
    throw new Error('Cannot read the apt configuration');
  }
  return stdout.toString().split('\n').filter(Boolean);
}

/** The name of a program that runs, or undefined when it ended. */
function nameOf(pid: string) {
  try {
    return readFileSync(`/proc/${pid}/comm`, 'utf8').trim();
  } catch {
    return undefined;
  }
}

/** Wait for a dpkg that outlives its apt, which a signal can end at any moment. */
async function dpkgEnded() {
  const group = /^0::(\/.*)$/mu.exec(readFileSync('/proc/self/cgroup', 'utf8'))![1]!;
  const list = join('/sys/fs/cgroup', group, 'cgroup.procs');
  while (
    readFileSync(list, 'utf8')
      .split('\n')
      .some((pid) => pid && nameOf(pid) === 'dpkg')
  ) {
    // eslint-disable-next-line no-await-in-loop
    await Bun.sleep(200);
  }
}

/** Run the real apt-get, as root. */
export const aptGet: RunApt = async (operands, { check, startWithin }) => {
  // Not in /run or /tmp, where programs may not start. The scripts of dpkg need /var/lib for that too.
  const own = mkdtempSync('/var/lib/handspike-apt-');
  const file = (name: string) => join(own, name);
  try {
    writeFileSync(file('check'), checkScript, { mode: 0o700 });
    // Apt reads this after the configuration of the Node. The check must come before a hook that
    // runs scripts of the new packages, and nothing on the Node may drop it.
    writeFileSync(
      file('check.conf'),
      `#clear DPkg::Pre-Install-Pkgs;
DPkg::Pre-Install-Pkgs { "${file('check')}"; };
DPkg::Tools::Options::${file('check')}::Version "3";
`,
    );
    const hooks = ownHooks().flatMap((hook) => ['-o', `DPkg::Pre-Install-Pkgs::=${hook}`]);
    const apt = Bun.spawn(
      [
        'apt-get',
        '-y',
        '-q',
        ...options,
        ...keepConfiguration,
        ...keepLists,
        ...plainOutput,
        // Only an uninstall has no version.
        ...(operands.every((operand) => operand.includes('=')) ? [] : keepProtected),
        '-c',
        file('check.conf'),
        ...hooks,
        'install',
        ...operands,
      ],
      { cwd: '/', env, stderr: Bun.file(file('messages')), stdin: 'ignore', stdout: 'ignore' },
    );
    let asked = false;
    let late = false;
    const latest = performance.now() + startWithin;
    while (apt.exitCode === null && apt.signalCode === null) {
      if (!asked && existsSync(file('list'))) {
        asked = true;
        // eslint-disable-next-line no-await-in-loop
        const allowed = await check(readFileSync(file('list'), 'utf8')).catch(() => false);
        writeFileSync(file('answer.part'), allowed ? 'yes' : 'no');
        renameSync(file('answer.part'), file('answer'));
      } else if (!asked && performance.now() > latest) {
        // Apt still prepares. Nothing that it could leave half done has started.
        late = true;
        apt.kill();
      }
      // eslint-disable-next-line no-await-in-loop
      await Bun.sleep(50);
    }
    if (asked && apt.signalCode !== null) {
      await dpkgEnded();
    }
    return { asked, late, messages: readFileSync(file('messages'), 'utf8') };
  } finally {
    rmSync(own, { force: true, recursive: true });
  }
};
