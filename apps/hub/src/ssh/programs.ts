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
 * group or by others, is owned by root, and has no access control list that could let another
 * account write it. On Linux, a POSIX list's mask caps every named user and group entry, and `ls`
 * shows the mask as the group bits, so the group-write check already refuses a list that could let
 * another account write, and a list whose mask grants no write, as `/home` carries on some systems,
 * is accepted, but only on a local filesystem with POSIX lists: an NFSv4 list from another kind of
 * server need not show a named entry's write in the group bits. On macOS, no entry may allow
 * anything, read with `ls -e`, since `ls` marks a list there with `@` instead of `+` when the entry
 * also has an extended attribute. On a test's machine it may instead be owned by the layout's
 * `$owner`; `$owner` is root everywhere else. `chain_safe` walks a folder's absolute path as
 * written, from `/` down, and holds when each part is a folder, not a symbolic link, and
 * `entry_safe`; it names on standard error the first part that is not, with its `ls -ldn` line.
 * Each part is checked only after the folder above it, so no other account can change a part once
 * it passed. Given `make`, it first makes each missing part, below a part that passed, with mode
 * 0755 and given to `$owner:$group`. When another install made the part first, the part is checked
 * as any other part is.
 */
const safetyFunctions = String.raw`
system=$(uname -s)
entry_safe() {
  e=$1
  l=$(ls -ldn -- "$e" 2>/dev/null) || return 1
  set -- $l
  case $1 in ?????w*|????????w*) return 1 ;; esac
  [ "$3" = 0 ] || [ "$3" = "$owner" ] || return 1
  if [ "$system" = Darwin ]; then
    acl=$(ls -lden -- "$e" 2>/dev/null) || return 1
    case $(printf '%s\n' "$acl" | sed 1d) in *allow*) return 1 ;; esac
  else
    case $1 in
      ??????????+*)
        fs=$(stat -f -c %T -- "$e" 2>/dev/null) || return 1
        case $fs in ext2/ext3|xfs|btrfs|tmpfs|zfs|f2fs|overlayfs) ;; *) return 1 ;; esac
        ;;
    esac
  fi
  return 0
}
part_safe() {
  [ ! -L "$1" ] && [ -d "$1" ] && entry_safe "$1" && return 0
  printf 'refused: %s\n' "$(ls -ldn -- "$1" 2>&1)" >&2
  return 1
}
chain_safe() {
  case $1 in /*) ;; *) return 1 ;; esac
  part_safe / || return 1
  m=$2 p=
  IFS=/
  set -- $1
  unset IFS
  for part; do
    case $part in '') continue ;; .|..) return 1 ;; esac
    p=$p/$part
    if [ "$m" = make ] && [ ! -e "$p" ] && [ ! -L "$p" ]; then
      if err=$(mkdir -m 0755 -- "$p" 2>&1); then
        chown -- "$owner:$group" "$p" && chmod 0755 "$p" || exit 1
      elif [ ! -e "$p" ] && [ ! -L "$p" ]; then
        printf '%s\n' "$err" >&2
        exit 1
      fi
    fi
    part_safe "$p" || return 1
  done
}
`;

/**
 * Reads the installed copy as the login account. Arguments: the folder, the file name, the owner's
 * user ID, then the words of the hash program, which reads the file on its input. Prints
 * `missing`, `unsafe` when the copy or a folder above it is a symbolic link or not root's alone,
 * `unrunnable` when not every account can run it, so the Hub installs it again, or the copy's
 * SHA-256.
 */
export const checkScript = String.raw`set -f
d=$1 n=$2 owner=$3
shift 3
${safetyFunctions}
f=$d/$n
if [ ! -e "$f" ] && [ ! -L "$f" ]; then echo missing; exit 0; fi
if [ -L "$f" ] || [ ! -f "$f" ] || ! entry_safe "$f" || ! chain_safe "$d"; then echo unsafe; exit 0; fi
case $(ls -ldn -- "$f") in -??x??x??x*) ;; *) echo unrunnable; exit 0 ;; esac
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
 * owner's user ID, the owner's group ID, the build's SHA-256, then the words of the hash program,
 * which reads a file on its input. Checks the folder and every folder above it, from `/` down,
 * making only the missing ones. Then it copies the upload, with mode 0700, beside the old copy
 * under a name of its own run, and checks that copy's SHA-256: only a copy of the build gets mode
 * 0755 and is renamed into place. The login account owns the upload and could swap it for a link
 * to a file only root may read, which `install` would follow; such a copy is removed unread by
 * anyone else. Changes no folder that exists. Prints `unsafe` and exits 3 when a folder is a
 * symbolic link or not root's alone, and `mismatch` and exits 4 when the copy is not the build.
 */
export const installScript = String.raw`set -f
src=$1 d=$2 n=$3 owner=$4 group=$5 want=$6
shift 6
${safetyFunctions}
umask 077
if ! chain_safe "$d" make; then echo unsafe; exit 3; fi
staged=$d/.$n.$$.new
install -o "$owner" -g "$group" -m 0700 "$src" "$staged" || exit 1
s=$("$@" < "$staged") || { rm -f -- "$staged"; exit 1; }
set -- $s
if [ "$1" != "$want" ]; then rm -f -- "$staged"; echo mismatch; exit 4; fi
chmod 0755 "$staged" && mv -f -- "$staged" "$d/$n"
`;

/** The words of the program that prints the SHA-256 of its input, on each system. */
export function hashProgram(system: 'darwin' | 'linux'): string[] {
  return system === 'darwin' ? ['shasum', '-a', '256'] : ['sha256sum'];
}
