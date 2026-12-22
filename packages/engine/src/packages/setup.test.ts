import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { describe, expect, test } from 'vite-plus/test';

import type { Inventory } from '../inventory/schema.js';
import { composePackages, packageDocument } from '../layers/packages.js';
import { defaultSetup, miseSetup, setupSteps } from './setup.js';

type Facts = Inventory['facts'];
const yes = { status: 'yes' } as const;
const no = { status: 'no' } as const;

function packages(yaml: Record<string, unknown>) {
  return composePackages([{ scope: 'base', value: packageDocument.parse(yaml) }], []);
}
const hello = { items: [{ manager: 'brew', name: 'hello' }] };
const names = (config: ReturnType<typeof composePackages>, facts: Facts) =>
  setupSteps(config, facts).map((step) => step.name);

describe('setupSteps', () => {
  test('a Mac without Homebrew or developer tools installs the tools before Homebrew', () => {
    const steps = setupSteps(packages(hello), { git: no, 'xcode-tools': no, homebrew: no });
    expect(
      steps.map(({ name, elevation, needsFacts }) => ({ name, elevation, needsFacts })),
    ).toEqual([
      { name: 'packages.xcode', elevation: 'sudo', needsFacts: ['git', 'homebrew', 'xcode-tools'] },
      { name: 'packages.homebrew', elevation: 'sudo', needsFacts: ['homebrew'] },
    ]);
  });

  test('working developer tools leave only Homebrew to install', () => {
    expect(names(packages(hello), { git: yes, 'xcode-tools': yes, homebrew: no })).toEqual([
      'packages.homebrew',
    ]);
  });

  test('missing Git alone still installs the developer tools', () => {
    expect(names(packages(hello), { git: no, 'xcode-tools': yes, homebrew: no })).toEqual([
      'packages.xcode',
      'packages.homebrew',
    ]);
  });

  test('an existing Homebrew needs no default setup, even without developer tools', () => {
    expect(names(packages(hello), { git: no, 'xcode-tools': no, homebrew: yes })).toEqual([]);
  });

  test('unknown or unreported facts keep the default steps, held by their needed facts', () => {
    const steps = setupSteps(packages(hello), {
      git: yes,
      'xcode-tools': { status: 'unknown', reason: 'timed out' },
    });
    expect(steps.map((step) => [step.name, step.needsFacts])).toEqual([
      ['packages.xcode', ['git', 'homebrew', 'xcode-tools']],
      ['packages.homebrew', ['homebrew']],
    ]);
  });

  test('only a present declaration needs Homebrew', () => {
    const facts = { git: no, 'xcode-tools': no, homebrew: no };
    expect(names(packages({}), facts)).toEqual([]);
    expect(
      names(packages({ items: [{ manager: 'brew', name: 'tree', state: 'absent' }] }), facts),
    ).toEqual([]);
  });

  test('a fleet replacement runs even where the tools are present, so it can update them', () => {
    const config = packages({
      ...hello,
      setup: {
        xcode: { check: 'exit 0', apply: 'exit 0' },
        homebrew: { check: 'brew-is-current', apply: 'brew update', elevation: 'user' },
      },
    });
    const steps = setupSteps(config, { git: yes, 'xcode-tools': yes, homebrew: yes });
    expect(steps).toEqual([
      {
        name: 'packages.xcode',
        state: 'present',
        check: 'exit 0',
        apply: 'exit 0',
        checkTimeoutSeconds: 30,
        changeTimeoutSeconds: 600,
        inputs: {},
        outputs: [],
      },
      {
        name: 'packages.homebrew',
        state: 'present',
        elevation: 'user',
        check: 'brew-is-current',
        apply: 'brew update',
        checkTimeoutSeconds: 30,
        changeTimeoutSeconds: 600,
        inputs: {},
        outputs: [],
      },
    ]);
  });

  test('a replacement Homebrew step still follows the default developer tools', () => {
    const config = packages({ ...hello, setup: { homebrew: { check: 'exit 1', apply: 'true' } } });
    expect(names(config, { git: no, 'xcode-tools': no, homebrew: no })).toEqual([
      'packages.xcode',
      'packages.homebrew',
    ]);
    expect(names(config, { git: no, 'xcode-tools': no, homebrew: yes })).toEqual([
      'packages.homebrew',
    ]);
  });
});

test('the default steps are valid Bash', () => {
  for (const step of Object.values(defaultSetup())) {
    for (const body of [step.check, step.apply ?? '']) {
      expect(spawnSync('/bin/bash', ['--noprofile', '--norc', '-n', '-c', body]).status).toBe(0);
    }
  }
});

// A scratch filesystem root holding scripted stand-ins for the macOS programs the steps run.
function node(platform = 'Darwin') {
  const root = makeScratchDirectory('setup');
  const log = join(root, 'log');
  const home = join(root, 'home');
  mkdirSync(join(root, 'tmp'), { recursive: true });
  mkdirSync(home);
  const program = (path: string, body: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(
      join(root, path),
      `#!/bin/bash\nprintf '%s\\n' "${path} $*" >> '${log}'\n${body}\n`,
      { mode: 0o755 },
    );
  };
  const file = (path: string, text = '') => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  program('/usr/bin/uname', `echo ${platform}`);
  program(
    '/usr/bin/sudo',
    '[[ "$1 $2 $3 $4" == "-k -A -u root" && -n $SUDO_ASKPASS ]] || exit 1\nshift 4\nexec "$@"',
  );
  program('/usr/bin/arch', 'shift\nexec "$@"');
  program('/usr/sbin/sysctl', 'exit 1');
  program('/usr/bin/git', 'echo "git version 2.39.5 (Apple Git-154)"');
  const run = (body: string) => {
    const result = spawnSync('/bin/bash', ['--noprofile', '--norc', '-c', body], {
      cwd: home,
      env: {
        PATH: '/usr/bin:/bin',
        HOME: home,
        TMPDIR: join(root, 'tmp'),
        SUDO_ASKPASS: '/helper',
      },
      encoding: 'utf8',
    });
    return { code: result.status, stderr: result.stderr };
  };
  const calls = () =>
    existsSync(log)
      ? readFileSync(log, 'utf8')
          .trimEnd()
          .split('\n')
          .map((line) => line.replaceAll(root, ''))
      : [];
  return { root, program, file, run, calls };
}

const noDeveloperDirectory =
  'echo "xcode-select: error: unable to get active developer directory..." >&2; exit 2';

describe('the default Xcode Command Line Tools step', () => {
  function xcode(machine: ReturnType<typeof node>) {
    return defaultSetup({ root: machine.root }).xcode;
  }

  test('its check reports absence only when no developer tools exist at all', () => {
    const machine = node();
    machine.program('/usr/bin/xcode-select', noDeveloperDirectory);
    expect(machine.run(xcode(machine).check).code).toBe(1);
  });

  test('its check fails on a leftover installation instead of reporting absence', () => {
    const machine = node();
    machine.program('/usr/bin/xcode-select', noDeveloperDirectory);
    machine.file('/Library/Developer/CommandLineTools/usr/lib/leftover');
    const result = machine.run(xcode(machine).check);
    expect(result.code).toBe(3);
    expect(result.stderr).toContain('Repair or remove');
  });

  test('its check settles on a selected compiler and a working system Git', () => {
    const machine = node();
    const developer = join(machine.root, 'Library/Developer/CommandLineTools');
    machine.program('/usr/bin/xcode-select', `echo '${developer}'`);
    machine.program('/Library/Developer/CommandLineTools/usr/bin/clang', '');
    expect(machine.run(xcode(machine).check).code).toBe(0);
    machine.program('/usr/bin/git', 'exit 1');
    expect(machine.run(xcode(machine).check).code).toBe(3);
  });

  test('its check fails off macOS', () => {
    const machine = node('Linux');
    expect(machine.run(xcode(machine).check).code).toBe(3);
  });

  test('its apply installs the newest offered tools with sudo and selects them', () => {
    const machine = node();
    machine.program(
      '/usr/bin/xcode-select',
      `[[ $1 == --switch ]] && exit 0\n${noDeveloperDirectory}`,
    );
    machine.program(
      '/usr/sbin/softwareupdate',
      `[[ $1 == --list ]] || exit 0
cat <<'LIST'
Software Update found the following new or updated software:
* Label: Command Line Tools for Xcode-9.4
	Title: Command Line Tools for Xcode, Version: 9.4, Recommended: YES,
* Label: Command Line Tools for Xcode-16.2
	Title: Command Line Tools for Xcode, Version: 16.2, Recommended: YES,
* Label: macOS Sequoia 15.3-24D60
	Title: macOS Sequoia 15.3, Version: 15.3, Recommended: YES, Action: restart,
LIST`,
    );
    const placeholder = '/tmp/.com.apple.dt.CommandLineTools.installondemand.in-progress';
    expect(machine.run(xcode(machine).apply ?? '').code).toBe(0);
    expect(machine.calls()).toEqual([
      '/usr/bin/uname -s',
      '/usr/bin/xcode-select -p',
      '/usr/sbin/softwareupdate --list',
      '/usr/bin/sudo -k -A -u root /usr/sbin/softwareupdate --install Command Line Tools for Xcode-16.2',
      '/usr/sbin/softwareupdate --install Command Line Tools for Xcode-16.2',
      '/usr/bin/sudo -k -A -u root /usr/bin/xcode-select --switch /Library/Developer/CommandLineTools',
      '/usr/bin/xcode-select --switch /Library/Developer/CommandLineTools',
    ]);
    expect(existsSync(join(machine.root, placeholder))).toBe(false);
  });

  test('its apply changes nothing when the tools are already there', () => {
    const machine = node();
    const developer = join(machine.root, 'Applications/Xcode.app/Contents/Developer');
    machine.program('/usr/bin/xcode-select', `echo '${developer}'`);
    machine.program(
      '/Applications/Xcode.app/Contents/Developer/Toolchains/XcodeDefault.xctoolchain/usr/bin/clang',
      '',
    );
    expect(machine.run(xcode(machine).apply ?? '').code).toBe(0);
    expect(machine.calls().filter((call) => !call.startsWith('/usr/bin/uname'))).toEqual([
      '/usr/bin/xcode-select -p',
      '/usr/bin/git --version',
    ]);
  });
});

describe('the default Homebrew step', () => {
  function homebrew(machine: ReturnType<typeof node>, sha256 = '0'.repeat(64)) {
    return defaultSetup({
      root: machine.root,
      installer: { url: 'https://example.com/install.sh', sha256 },
    }).homebrew;
  }
  // Serves a scripted installer and returns its digest.
  function downloadable(machine: ReturnType<typeof node>) {
    const source = join(machine.root, 'installer.sh');
    const installer = `#!/bin/bash\necho "installer NONINTERACTIVE=$NONINTERACTIVE" >> '${join(machine.root, 'log')}'\n`;
    writeFileSync(source, installer);
    machine.program(
      '/usr/bin/curl',
      `while [[ $# -gt 0 ]]; do [[ $1 == --output ]] && out=$2; shift; done\ncp '${source}' "$out"`,
    );
    return createHash('sha256').update(installer).digest('hex');
  }
  function installed(machine: ReturnType<typeof node>, launcher: string, repository: string) {
    machine.program(launcher, 'echo "Homebrew 4.5.2"');
    machine.file(`${repository}/Library/Homebrew/brew.sh`);
    machine.file(`${repository}/Library/Homebrew/brew.rb`);
  }

  test('its check finds Homebrew in either native prefix', () => {
    const silicon = node();
    installed(silicon, '/opt/homebrew/bin/brew', '/opt/homebrew');
    expect(silicon.run(homebrew(silicon).check).code).toBe(0);
    const intel = node();
    installed(intel, '/usr/local/bin/brew', '/usr/local/Homebrew');
    expect(intel.run(homebrew(intel).check).code).toBe(0);
  });

  test('its check reports absence only when no Homebrew files exist', () => {
    const machine = node();
    machine.file('/usr/local/bin/other');
    expect(machine.run(homebrew(machine).check).code).toBe(1);
  });

  test('its check fails on an incomplete or broken installation', () => {
    const partial = node();
    partial.file('/opt/homebrew/Cellar/hello/2.12/bin/hello');
    expect(partial.run(homebrew(partial).check).code).toBe(3);
    const dangling = node();
    dangling.program('/usr/local/bin/brew', 'exit 0');
    expect(dangling.run(homebrew(dangling).check).code).toBe(3);
    const failing = node();
    installed(failing, '/opt/homebrew/bin/brew', '/opt/homebrew');
    failing.program('/opt/homebrew/bin/brew', 'exit 1');
    const result = failing.run(homebrew(failing).check);
    expect(result.code).toBe(3);
    expect(result.stderr).toContain('Repair it in place');
  });

  test('its apply runs the pinned installer natively on Apple silicon', () => {
    const machine = node();
    machine.program('/usr/sbin/sysctl', 'echo 1');
    const digest = downloadable(machine);
    expect(machine.run(homebrew(machine, digest).apply ?? '').code).toBe(0);
    const calls = machine.calls();
    expect(calls.some((call) => call.includes('/usr/bin/arch -arm64 /bin/bash'))).toBe(true);
    expect(calls.at(-1)).toBe('installer NONINTERACTIVE=1');
  });

  test('its apply runs the pinned installer directly on Intel', () => {
    const machine = node();
    const digest = downloadable(machine);
    expect(machine.run(homebrew(machine, digest).apply ?? '').code).toBe(0);
    const calls = machine.calls();
    expect(calls.some((call) => call.startsWith('/usr/bin/arch'))).toBe(false);
    expect(calls.at(-1)).toBe('installer NONINTERACTIVE=1');
  });

  test('its apply refuses an installer that does not match the pin', () => {
    const machine = node();
    downloadable(machine);
    const result = machine.run(homebrew(machine).apply ?? '');
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain('pinned SHA-256');
    expect(machine.calls()).not.toContain('installer NONINTERACTIVE=1');
  });

  test('its apply never runs the installer over an existing or broken installation', () => {
    const present = node();
    installed(present, '/usr/local/bin/brew', '/usr/local/Homebrew');
    downloadable(present);
    expect(present.run(homebrew(present).apply ?? '').code).toBe(0);
    const broken = node();
    broken.file('/opt/homebrew/bin/brew');
    downloadable(broken);
    expect(broken.run(homebrew(broken).apply ?? '').code).not.toBe(0);
    for (const machine of [present, broken]) {
      expect(machine.calls().some((call) => call.startsWith('/usr/bin/curl'))).toBe(false);
    }
  });

  test('production pins the measured official installer', () => {
    const { apply } = defaultSetup().homebrew;
    expect(apply).toContain(
      'https://raw.githubusercontent.com/Homebrew/install/6096e4c85b4908be92dafd6e9a49633622a0003e/install.sh',
    );
    expect(apply).toContain('1a3e980f037257256f665a6dd3a67091d6f760e62459ea73c1bbd2e454c6530b');
  });
});

test('after a fresh install a positive inspection keeps the checks that setup established', () => {
  const config = packages(hello);
  const fresh = setupSteps(config, { homebrew: no, git: no, 'xcode-tools': no });
  const retained = new Set(fresh.map((step) => step.name));
  expect(setupSteps(config, { homebrew: yes, git: yes, 'xcode-tools': yes }, retained)).toEqual(
    fresh,
  );
});

test('a request already in progress keeps its developer tools marker', () => {
  const machine = node();
  machine.program('/usr/bin/xcode-select', noDeveloperDirectory);
  const marker = '/tmp/.com.apple.dt.CommandLineTools.installondemand.in-progress';
  machine.file(marker, 'existing');
  const { apply } = defaultSetup({ root: machine.root }).xcode;
  expect(machine.run(apply ?? '').code).not.toBe(0);
  expect(readFileSync(join(machine.root, marker), 'utf8')).toBe('existing');
});

describe('the default mise step', () => {
  const pinned = { url: 'https://example.com/install.sh', version: 'v2026.12.7' };
  function mise(machine: ReturnType<typeof node>, sha256 = '0'.repeat(64)) {
    return defaultSetup({ root: machine.root, miseInstaller: { ...pinned, sha256 } }).mise;
  }
  const working = 'echo "2026.12.7 linux-x64 (2026-12-12)"';
  // Serves a scripted installer that puts a working mise where it is told, and returns its digest.
  function downloadable(machine: ReturnType<typeof node>, tool: 'shasum' | 'sha256sum' = 'shasum') {
    const source = join(machine.root, 'installer.sh');
    const installer = `#!/bin/sh
echo "installer MISE_INSTALL_PATH=$MISE_INSTALL_PATH MISE_VERSION=$MISE_VERSION MISE_CONFIG_DIR=$MISE_CONFIG_DIR" >> '${join(machine.root, 'log')}'
mkdir -p "\${MISE_INSTALL_PATH%/*}"
printf '#!/bin/sh\\n${working}\\n' > "$MISE_INSTALL_PATH"
chmod +x "$MISE_INSTALL_PATH"
`;
    writeFileSync(source, installer);
    machine.program(
      '/usr/bin/curl',
      `while [[ $# -gt 0 ]]; do [[ $1 == --output ]] && out=$2; shift; done\ncp '${source}' "$out"`,
    );
    const digest = createHash('sha256').update(installer).digest('hex');
    machine.program(`/usr/bin/${tool}`, `echo "${digest}  \${@: -1}"`);
    return digest;
  }

  test('it needs no elevation and works on macOS and Linux alike', () => {
    expect(defaultSetup().mise).toMatchObject({ name: 'packages.mise', elevation: 'user' });
    for (const platform of ['Darwin', 'Linux']) {
      const machine = node(platform);
      machine.program('/usr/bin/mise', working);
      expect(machine.run(mise(machine).check).code).toBe(0);
    }
  });

  test('its check finds a working mise in each known folder', () => {
    for (const launcher of [
      '/home/.local/bin/mise',
      '/opt/homebrew/bin/mise',
      '/usr/local/bin/mise',
      '/home/linuxbrew/.linuxbrew/bin/mise',
      '/usr/bin/mise',
    ]) {
      const machine = node('Linux');
      machine.program(launcher, working);
      expect(machine.run(mise(machine).check).code).toBe(0);
    }
  });

  test('its check reports absence only when no mise is in a known folder', () => {
    const machine = node('Linux');
    machine.program('/usr/local/bin/other', 'exit 0');
    expect(machine.run(mise(machine).check).code).toBe(1);
  });

  test('its check fails on a mise that does not run or is not a program', () => {
    const failing = node('Linux');
    failing.program('/usr/local/bin/mise', 'exit 1');
    const result = failing.run(mise(failing).check);
    expect(result.code).toBe(3);
    expect(result.stderr).toContain('does not run');
    const folder = node('Linux');
    folder.file('/opt/homebrew/bin/mise/leftover');
    expect(folder.run(mise(folder).check).code).toBe(3);
    const silent = node('Linux');
    silent.program('/usr/bin/mise', 'echo hello');
    expect(silent.run(mise(silent).check).code).toBe(3);
  });

  test('its apply runs the pinned installer of the pinned release into ~/.local/bin, then checks it', () => {
    const machine = node('Linux');
    const digest = downloadable(machine);
    const result = machine.run(mise(machine, digest).apply ?? '');
    expect(result.code).toBe(0);
    expect(machine.calls()).toContain(
      'installer MISE_INSTALL_PATH=/home/.local/bin/mise MISE_VERSION=v2026.12.7 MISE_CONFIG_DIR=',
    );
    expect(machine.run(mise(machine).check).code).toBe(0);
  });

  test('its apply checks the digest with sha256sum where shasum is missing', () => {
    const machine = node('Linux');
    const digest = downloadable(machine, 'sha256sum');
    expect(machine.run(mise(machine, digest).apply ?? '').code).toBe(0);
    expect(machine.calls().some((call) => call.startsWith('/usr/bin/sha256sum'))).toBe(true);
  });

  test('its apply refuses an installer that does not match the pin', () => {
    const machine = node('Linux');
    downloadable(machine);
    const result = machine.run(mise(machine).apply ?? '');
    expect(result.code).toBe(3);
    expect(result.stderr).toContain('pinned SHA-256');
    expect(machine.calls().some((call) => call.startsWith('installer'))).toBe(false);
  });

  test('its apply never installs a second copy over an existing or broken mise', () => {
    const present = node('Linux');
    present.program('/usr/bin/mise', working);
    downloadable(present);
    expect(present.run(mise(present).apply ?? '').code).toBe(0);
    const broken = node('Linux');
    broken.program('/usr/local/bin/mise', 'exit 1');
    downloadable(broken);
    expect(broken.run(mise(broken).apply ?? '').code).toBe(3);
    for (const machine of [present, broken]) {
      expect(machine.calls().some((call) => call.startsWith('/usr/bin/curl'))).toBe(false);
    }
  });

  test('production pins the measured official installer of mise 2026.12.7', () => {
    const { apply } = defaultSetup().mise;
    expect(apply).toContain('https://github.com/jdx/mise/releases/download/v2026.12.7/install.sh');
    expect(apply).toContain('6bc3c4745b5adce4035ec6a83fc6c5406d0a434cdde4121ea3ce0c4dce3516c2');
    expect(apply).toContain("MISE_VERSION='v2026.12.7'");
  });
});

describe('miseSetup', () => {
  const node22 = { items: [{ manager: 'mise', name: 'node', version: '22' }] };
  const software = (paths: string[]) => ({
    home: '/home/user',
    software: paths.map((path) => ({ path, kind: 'executable' as const })),
  });

  test('only a present mise item selects the mise step, and Homebrew steps stay out of it', () => {
    expect(miseSetup(packages(hello), false, software([]))).toEqual({ steps: [] });
    expect(
      miseSetup(
        packages({ items: [{ manager: 'mise', name: 'node', state: 'absent' }] }),
        false,
        software([]),
      ),
    ).toEqual({ steps: [] });
    expect(names(packages(node22), { git: no, 'xcode-tools': no, homebrew: no })).toEqual([]);
  });

  test('with no mise found and none in the inventory, the default step comes first', () => {
    expect(miseSetup(packages(node22), false, software(['/usr/bin/git']))).toEqual({
      steps: [defaultSetup().mise],
    });
  });

  test('a mise elsewhere holds the step and names its path, so no second copy is installed', () => {
    expect(miseSetup(packages(node22), false, software(['/home/user/bin/mise'])).hold).toBe(
      'packages:mise:elsewhere:/home/user/bin/mise',
    );
  });

  test('a mise in a known folder that the capture has not seen yet is not elsewhere', () => {
    for (const path of ['/home/user/.local/bin/mise', '/usr/local/bin/mise', '/usr/bin/mise']) {
      expect(miseSetup(packages(node22), false, software([path]))).toEqual({
        steps: [defaultSetup().mise],
      });
    }
    expect(miseSetup(packages(node22), false, software(['/home/other/.local/bin/mise'])).hold).toBe(
      'packages:mise:elsewhere:/home/other/.local/bin/mise',
    );
  });

  test('a missing inventory or capture holds the step', () => {
    expect(miseSetup(packages(node22), false, undefined).hold).toBe('a current inventory');
    expect(miseSetup(packages(node22), undefined, software([])).hold).toBe(
      'a current package capture',
    );
  });

  test('a mise found in a known folder needs no step, unless the step is already monitored', () => {
    expect(miseSetup(packages(node22), true, software([]))).toEqual({ steps: [] });
    expect(miseSetup(packages(node22), true, software([]), new Set(['packages.mise']))).toEqual({
      steps: [defaultSetup().mise],
    });
  });

  test('a fleet replacement is planned as it is', () => {
    const config = packages({ ...node22, setup: { mise: { check: 'exit 0', apply: 'true' } } });
    expect(miseSetup(config, false, software(['/home/user/bin/mise']))).toEqual({
      steps: [config.setup.mise],
    });
  });
});
