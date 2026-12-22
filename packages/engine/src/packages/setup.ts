import type { Inventory } from '../inventory/schema.js';
import type { composePackages } from '../layers/packages.js';
import { scriptInputs } from '../layers/scripts.js';
import type { Script } from '../layers/scripts.js';
import { miseLaunchers } from './mise.js';

// The official installer, pinned to a reviewed commit and its measured digest.
const homebrewInstaller = {
  url: 'https://raw.githubusercontent.com/Homebrew/install/6096e4c85b4908be92dafd6e9a49633622a0003e/install.sh',
  sha256: '1a3e980f037257256f665a6dd3a67091d6f760e62459ea73c1bbd2e454c6530b',
};

// The official mise installer of a pinned release, at its measured digest. It installs that
// release, checking the archive against the checksums built into it.
export const miseInstaller = {
  url: 'https://github.com/jdx/mise/releases/download/v2026.12.7/install.sh',
  sha256: '6bc3c4745b5adce4035ec6a83fc6c5406d0a434cdde4121ea3ce0c4dce3516c2',
  version: 'v2026.12.7',
};

const toolsPath = 'PATH=/usr/bin:/bin:/usr/sbin:/sbin LC_ALL=C';

// Shared by check and apply: exit 0 when settled, 1 only when nothing exists,
// and 3 for anything an installer must not touch. Only ENOENT is absence.
function prelude(root: string, step: string) {
  return `
export LC_ALL=C
if [[ $(${root}/usr/bin/uname -s) != Darwin ]]; then
  echo "The ${step} setup step supports macOS only." >&2
  exit 3
fi
missing() {
  local error
  error=$(/bin/ls -d -- "$1" 2>&1) && return 1
  [[ $error == *": No such file or directory" ]]
}
`;
}

function xcodeScripts(root: string) {
  // Ignore overrides such as DEVELOPER_DIR, and never launch the Git shim before
  // a compiler is selected: it could open an interactive installer.
  const state = `${prelude(root, 'Xcode Command Line Tools')}
tools_state() {
  local developer version
  if developer=$(/usr/bin/env -i ${toolsPath} ${root}/usr/bin/xcode-select -p 2>&1); then
    if [[ -f $developer/usr/bin/clang && -x $developer/usr/bin/clang ]] ||
       [[ -f $developer/Toolchains/XcodeDefault.xctoolchain/usr/bin/clang &&
          -x $developer/Toolchains/XcodeDefault.xctoolchain/usr/bin/clang ]]; then
      if version=$(/usr/bin/env -i ${toolsPath} ${root}/usr/bin/git --version 2>/dev/null) &&
         [[ $version == "git version "[0-9]* ]]; then
        return 0
      fi
      echo "Git does not run with the developer tools selected at $developer. Repair them, then plan again." >&2
      return 3
    fi
    echo "The developer tools selected at $developer have no compiler. Repair or remove them, then plan again." >&2
    return 3
  fi
  if [[ $developer == *"unable to get active developer directory"* ]] &&
     missing ${root}/Library/Developer/CommandLineTools && missing ${root}/Applications/Xcode.app; then
    return 1
  fi
  echo "Found developer tools that xcode-select cannot use. Repair or remove them, then plan again." >&2
  return 3
}
`;
  // The placeholder makes Software Update offer the tools without a desktop session.
  const apply = `${state}
tools_state
case $? in
  0) exit 0;;
  1) ;;
  *) exit 3;;
esac
placeholder=${root}/tmp/.com.apple.dt.CommandLineTools.installondemand.in-progress
missing "$placeholder" && (set -C; : > "$placeholder") || exit 3
trap '/bin/rm -- "$placeholder"' EXIT
list=$(${root}/usr/sbin/softwareupdate --list 2>&1) || {
  echo "Software Update could not list available updates." >&2
  exit 3
}
label=$(printf '%s\\n' "$list" | /usr/bin/sed -n 's/^\\* Label: \\(Command Line Tools.*[^[:space:]]\\)[[:space:]]*$/\\1/p' |
  /usr/bin/sort -V | /usr/bin/tail -n 1)
if [[ -z $label ]]; then
  echo "Software Update offered no Command Line Tools for Xcode. Install them on the Node, then plan again." >&2
  exit 3
fi
${root}/usr/bin/sudo -k -A -u root ${root}/usr/sbin/softwareupdate --install "$label" || exit 3
${root}/usr/bin/sudo -k -A -u root ${root}/usr/bin/xcode-select --switch ${root}/Library/Developer/CommandLineTools || exit 3
`;
  return { check: `${state}\ntools_state\n`, apply };
}

function homebrewScripts(root: string, installer: { url: string; sha256: string }) {
  // Use an existing installation in place in either native prefix. A partial one
  // belongs to the operator: Handspike never installs a second copy beside it.
  const state = `${prelude(root, 'Homebrew')}
problem=
prefix_state() {
  local launcher=${root}$1 repository=${root}$2 version
  if [[ -f $launcher && -x $launcher && -f $repository/Library/Homebrew/brew.sh &&
        -r $repository/Library/Homebrew/brew.sh && -f $repository/Library/Homebrew/brew.rb &&
        -r $repository/Library/Homebrew/brew.rb ]]; then
    if version=$(/usr/bin/env -i HOME="$HOME" ${toolsPath} HOMEBREW_NO_AUTO_UPDATE=1 \\
         HOMEBREW_NO_ANALYTICS=1 "$launcher" --version 2>/dev/null) && [[ $version == "Homebrew "* ]]; then
      return 0
    fi
    problem="Homebrew at $2 does not run. Repair it in place, then plan again."
    return 3
  fi
  if ! missing "$launcher" || ! missing "$repository"; then
    problem="Found an incomplete Homebrew installation at $2. Repair it in place, then plan again."
    return 3
  fi
  return 1
}
homebrew_state() {
  local silicon intel
  prefix_state /opt/homebrew/bin/brew /opt/homebrew
  silicon=$?
  [[ $silicon == 0 ]] && return 0
  prefix_state /usr/local/bin/brew /usr/local/Homebrew
  intel=$?
  [[ $intel == 0 ]] && return 0
  [[ $silicon == 1 && $intel == 1 ]] && return 1
  echo "$problem Handspike never installs a second copy." >&2
  return 3
}
`;
  // On Apple silicon, run the installer natively even when the Agent runs under Rosetta.
  const apply = `${state}
homebrew_state
case $? in
  0) exit 0;;
  1) ;;
  *) exit 3;;
esac
directory=$(/usr/bin/mktemp -d "\${TMPDIR:-/tmp}/handspike-homebrew.XXXXXX") || exit 3
trap '/bin/rm -r -- "$directory"' EXIT
installer=$directory/install.sh
${root}/usr/bin/curl --fail --silent --show-error --location --proto =https \\
  --output "$installer" '${installer.url}' || exit 3
digest=$(/usr/bin/shasum -a 256 "$installer") || exit 3
if [[ \${digest%% *} != '${installer.sha256}' ]]; then
  echo "The downloaded Homebrew installer does not match its pinned SHA-256. Nothing was run." >&2
  exit 3
fi
if [[ $(${root}/usr/sbin/sysctl -n hw.optional.arm64 2>/dev/null) == 1 ]]; then
  NONINTERACTIVE=1 ${root}/usr/bin/arch -arm64 /bin/bash "$installer"
else
  NONINTERACTIVE=1 /bin/bash "$installer"
fi
`;
  return { check: `${state}\nhomebrew_state\n`, apply };
}

// Use the first mise in a known folder in place, on macOS and Linux. Anything there that does
// not run belongs to the operator: Handspike never installs a second copy beside it.
function miseScripts(root: string, installer: typeof miseInstaller) {
  const launchers = [
    '"$HOME/.local/bin/mise"',
    ...['/opt/homebrew', '/usr/local', '/home/linuxbrew/.linuxbrew', '/usr'].map(
      (prefix) => `${root}${prefix}/bin/mise`,
    ),
  ].join(' ');
  const state = `
export LC_ALL=C
missing() {
  local error
  error=$(/bin/ls -d -- "$1" 2>&1) && return 1
  [[ $error == *": No such file or directory" ]]
}
mise_state() {
  local launcher version
  for launcher in ${launchers}; do
    missing "$launcher" && continue
    if [[ -f $launcher && -x $launcher ]] &&
       version=$(/usr/bin/env -i HOME="$HOME" PATH=/usr/bin:/bin MISE_NO_ENV=1 "$launcher" --version 2>/dev/null) &&
       [[ $version =~ ^[0-9]{4}\\.[0-9]+\\.[0-9]+ ]]; then
      return 0
    fi
    echo "Found mise at $launcher, but it does not run. Repair or remove it, then plan again. Handspike never installs a second copy." >&2
    return 3
  done
  return 1
}
`;
  const apply = `${state}
mise_state
case $? in
  0) exit 0;;
  1) ;;
  *) exit 3;;
esac
directory=$(/usr/bin/env mktemp -d "\${TMPDIR:-/tmp}/handspike-mise.XXXXXX") || exit 3
trap '/bin/rm -r -- "$directory"' EXIT
installer=$directory/install.sh
${root}/usr/bin/curl --fail --silent --show-error --location --proto =https \\
  --output "$installer" '${installer.url}' || exit 3
if [[ -x ${root}/usr/bin/shasum ]]; then
  digest=$(${root}/usr/bin/shasum -a 256 "$installer") || exit 3
elif [[ -x ${root}/usr/bin/sha256sum ]]; then
  digest=$(${root}/usr/bin/sha256sum "$installer") || exit 3
else
  echo "Installing mise needs shasum or sha256sum. Install one, then plan again." >&2
  exit 3
fi
if [[ \${digest%% *} != '${installer.sha256}' ]]; then
  echo "The downloaded mise installer does not match its pinned SHA-256. Nothing was run." >&2
  exit 3
fi
/usr/bin/env -i HOME="$HOME" PATH=/usr/bin:/bin:/usr/sbin:/sbin LC_ALL=C TMPDIR="\${TMPDIR:-/tmp}" \\
  MISE_INSTALL_PATH="$HOME/.local/bin/mise" MISE_VERSION='${installer.version}' /bin/sh "$installer" || exit 3
mise_state
`;
  return { check: `${state}\nmise_state\n`, apply };
}

/**
 * The default setup steps. They run as the managed account and call sudo through
 * the run's password helper only to install. `root` prefixes every system path a
 * step inspects or runs, so tests can supply a scratch machine with scripted programs.
 */
export function defaultSetup(
  options: {
    root?: string;
    installer?: typeof homebrewInstaller;
    miseInstaller?: typeof miseInstaller;
  } = {},
) {
  const { root = '', installer = homebrewInstaller } = options;
  const mise = options.miseInstaller ?? miseInstaller;
  if (
    !/^[\w./-]*$/u.test(root) ||
    ![installer.url, mise.url].every((url) => /^https:\/\/[\w./-]+$/u.test(url)) ||
    !/^v[\d.]+$/u.test(mise.version)
  ) {
    throw new Error('setup paths must be plain absolute paths');
  }
  const step = (
    name: string,
    scripts: { check: string; apply: string },
    seconds: number,
    elevation: 'sudo' | 'user' = 'sudo',
  ) =>
    scriptInputs.parse({
      name,
      state: 'present',
      elevation,
      ...scripts,
      checkTimeoutSeconds: 30,
      changeTimeoutSeconds: seconds,
      inputs: {},
      outputs: [],
    });
  return {
    xcode: step('packages.xcode', xcodeScripts(root), 3600),
    homebrew: step('packages.homebrew', homebrewScripts(root, installer), 1800),
    mise: step('packages.mise', miseScripts(root, mise), 1800, 'user'),
  };
}

/**
 * The setup steps that must run before the Node's package operations, in order.
 * Keep monitoring a step after setup succeeds. Otherwise the next positive
 * inspection would schedule a retirement. A fleet replacement can update a tool
 * already present when Handspike first takes over.
 */
export function setupSteps(
  config: ReturnType<typeof composePackages>,
  facts: Inventory['facts'],
  monitored: ReadonlySet<string> = new Set(),
): Script[] {
  if (!config.items.some((item) => item.manager === 'brew' && item.state === 'present')) {
    return [];
  }
  const working = (name: string) => facts[name]?.status === 'yes';
  const defaults = defaultSetup();
  const steps: Script[] = [];
  if (config.setup.xcode) {
    steps.push(config.setup.xcode);
  } else if (
    monitored.has(defaults.xcode.name) ||
    (!working('homebrew') && !(working('git') && working('xcode-tools')))
  ) {
    steps.push({ ...defaults.xcode, needsFacts: ['git', 'homebrew', 'xcode-tools'] });
  }
  if (config.setup.homebrew) {
    steps.push(config.setup.homebrew);
  } else if (monitored.has(defaults.homebrew.name) || !working('homebrew')) {
    steps.push({ ...defaults.homebrew, needsFacts: ['homebrew'] });
  }
  return steps;
}

/**
 * Whether the Hub plans the mise setup step before the Node's mise items (docs/packages.md), and
 * what holds them. `found` is whether the Agent's current package capture found mise in a known
 * folder, undefined when it has not reported mise. With none found, the Agent's current inventory
 * decides: a `mise` program anywhere else holds the step and the items and names its path, so
 * Handspike never installs a second copy; no `mise` plans the step; and a missing inventory holds
 * them. A `mise` in a known folder is not elsewhere: the capture has not seen it yet, and the
 * step's own check finds it. `home` is the Node's home folder, which places `~/.local/bin/mise`.
 * A fleet replacement of the step is planned as it is. A step already monitored stays planned,
 * so a later positive capture does not retire it.
 */
export function miseSetup(
  config: ReturnType<typeof composePackages>,
  found: boolean | undefined,
  inventory: (Pick<Inventory, 'software'> & { home: string }) | undefined,
  monitored: ReadonlySet<string> = new Set(),
): { steps: Script[]; hold?: string } {
  if (!config.items.some((item) => item.manager === 'mise' && item.state === 'present')) {
    return { steps: [] };
  }
  if (config.setup.mise) {
    return { steps: [config.setup.mise] };
  }
  const step = defaultSetup().mise;
  const kept = monitored.has(step.name) ? [step] : [];
  if (found === undefined) {
    return { steps: [step], hold: 'a current package capture' };
  }
  if (found) {
    return { steps: kept };
  }
  if (inventory === undefined) {
    return { steps: [step], hold: 'a current inventory' };
  }
  const known = new Set(miseLaunchers(inventory.home));
  const elsewhere = inventory.software.find(
    (entry) =>
      entry.kind === 'executable' &&
      entry.path.split('/').at(-1) === 'mise' &&
      !known.has(entry.path),
  );
  if (elsewhere) {
    return { steps: [step], hold: `packages:mise:elsewhere:${elsewhere.path}` };
  }
  return { steps: [step] };
}
