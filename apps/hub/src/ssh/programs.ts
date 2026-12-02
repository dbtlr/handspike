// The fixed programs the Hub runs on the far machine before the build is in place (ADR-0045), as
// POSIX `sh` scripts. Each runs as `sh -c <script> sh <arguments>`, quoted for the login account's
// shell, so every value reaches it as an argument and none is spliced into the script's text.

/** Where the installed copy goes on the far machine, and who owns it. */
export type InstallLayout = {
  /** The folder that holds the installed copy on each system. */
  folder: (system: 'darwin' | 'linux') => string;
  /** The installed copy's file name. */
  name: string;
  /** The owner the copy, its folder, and every folder above it must have. */
  owner: { uid: number; gid: number };
};

/**
 * The installed copy's place on every machine: a folder of root's in `/usr/local/libexec`, a
 * folder for programs other programs run, which is root's on a stock Linux and macOS alike. Only
 * a test states another, so that it installs inside its checkout as its own account.
 */
export const systemLayout: InstallLayout = {
  folder: () => '/usr/local/libexec/handspike',
  name: 'handspike-agent',
  owner: { gid: 0, uid: 0 },
};

/**
 * The shell functions the checks share. `entry_safe` holds when the entry is not writable by its
 * group or by others, and is owned by root with no access control list that could let another
 * account write it. On a test's machine it may instead be owned by the layout's `$owner`, with any
 * list a home folder carries on macOS; `$owner` is root everywhere else. `chain_safe` holds when a
 * folder, with symbolic links resolved, and every folder above it are each `entry_safe`.
 */
const safetyFunctions = String.raw`
entry_safe() {
  l=$(ls -ldn -- "$1" 2>/dev/null) || return 1
  set -- $l
  case $1 in ?????w*|????????w*) return 1 ;; esac
  if [ "$3" = 0 ]; then
    case $1 in ??????????+*) return 1 ;; esac
    return 0
  fi
  [ "$3" = "$owner" ]
}
chain_safe() {
  p=$(cd -P -- "$1" 2>/dev/null && pwd -P) || return 1
  while :; do
    entry_safe "$p" || return 1
    [ "$p" = / ] && return 0
    p=$(dirname -- "$p")
  done
}
`;

/**
 * Reads the installed copy as the login account. Arguments: the folder, the file name, the owner's
 * user ID, then the words of the hash program, which reads the file on its input. Prints
 * `missing`, `unsafe` when the copy or a folder above it is not root's alone, or the copy's
 * SHA-256.
 */
export const checkScript = String.raw`set -f
d=$1 n=$2 owner=$3
shift 3
${safetyFunctions}
f=$d/$n
if [ ! -e "$f" ] && [ ! -L "$f" ]; then echo missing; exit 0; fi
if [ -L "$f" ] || [ ! -f "$f" ] || ! entry_safe "$f" || ! chain_safe "$d"; then echo unsafe; exit 0; fi
s=$("$@" < "$f") || exit 1
set -- $s
printf '%s\n' "$1"
`;

/**
 * Receives the build on its input into a new folder only the login account can read. Prints that
 * folder; the build is the file `upload` in it.
 */
export const uploadScript = String.raw`umask 077
t=$(mktemp -d) || exit 1
if cat > "$t/upload"; then printf '%s\n' "$t"; else rm -r -- "$t"; exit 1; fi
`;

/** The name of the uploaded build in the folder `uploadScript` prints. */
export const uploadName = 'upload';

/**
 * Installs the uploaded build as root. Arguments: the uploaded file, the folder, the file name, the
 * owner's user ID, the owner's group ID. Makes the folder, gives it to the owner with mode 0755,
 * and checks it and every folder above it before it installs the copy with mode 0755 beside the
 * old one and renames it into place. Prints `unsafe` and exits 3 when a folder is not root's alone.
 */
export const installScript = String.raw`set -f
src=$1 d=$2 n=$3 owner=$4 group=$5
${safetyFunctions}
umask 022
mkdir -p -- "$d" && chown -- "$owner:$group" "$d" && chmod 0755 "$d" || exit 1
if ! chain_safe "$d"; then echo unsafe; exit 3; fi
install -o "$owner" -g "$group" -m 0755 "$src" "$d/.$n.new" || exit 1
mv -f -- "$d/.$n.new" "$d/$n"
`;

/** The words of the program that prints the SHA-256 of its input, on each system. */
export function hashProgram(system: 'darwin' | 'linux'): string[] {
  return system === 'darwin' ? ['shasum', '-a', '256'] : ['sha256sum'];
}
