// The fixed programs the Hub runs on the far machine before the build is in place (ADR-0045), as
// POSIX `sh` scripts. Each runs as `sh -c <script> sh <arguments>`, quoted for the login account's
// shell, so every value reaches it as an argument and none is spliced into the script's text.

/** Where the installed copy goes on the far machine, and who owns it. */
export type InstallLayout = {
  /**
   * The folder that holds the installed copy on each system, given the home folder of the account
   * the Hub logs in as, for a copy that lives in that account's own state.
   */
  folder: (system: 'darwin' | 'linux', home: string) => string;
  /** The installed copy's file name. */
  name: string;
  /**
   * The owner the copy, its folder, and every folder above it must have, beside root: root's own
   * IDs, or `login` for the account the Hub logs in as, whose IDs the Hub reads on the machine.
   */
  owner: { uid: number; gid: number } | 'login';
  /**
   * The mode of the copy and of each folder the install makes: 0755, which every account may run,
   * for a copy root owns and the Hub runs as any account; 0700, the owner's alone, for a copy in
   * an account's own state, which the Hub runs only as that account.
   */
  mode: 0o700 | 0o755;
};

/**
 * The installed copy's place under the server pattern (ADR-0045): a folder of root's in
 * `/usr/local/libexec`, a folder for programs other programs run, which is root's on a stock
 * Linux and macOS alike. Root installs it, and the Hub may run it as any account. Only a test
 * states another, so that it installs inside its checkout as its own account.
 */
export const systemLayout: InstallLayout = {
  folder: () => '/usr/local/libexec/handspike',
  mode: 0o755,
  name: 'handspike-agent',
  owner: { gid: 0, uid: 0 },
};

/**
 * The installed copy's place when the Hub logs in as the one account a Node is (ADR-0045): a
 * folder of the account's own state, `~/.local/state/handspike-executor`, apart from the Agent's
 * own folders and the Agent's binary. The account installs it, without sudo, and the Hub runs it
 * only as that account, never as root or another account.
 */
export const accountLayout: InstallLayout = {
  folder: (_system, home) => `${home}/.local/state/handspike-executor`,
  mode: 0o700,
  name: 'handspike-agent',
  owner: 'login',
};

/**
 * The shell functions the checks share. `entry_safe` holds when the entry is not writable by its
 * group or by others, belongs to root or the layout's `$owner`, and has no access control list
 * that could let another account write it. `$owner` is the login account for its private copy
 * and root for the server pattern, where tests stand in for root with their own account.
 * On Linux, a POSIX list's mask caps every named user and group entry, and `ls`
 * shows the mask as the group bits, so the group-write check already refuses a list that could let
 * another account write, and a list whose mask grants no write, as `/home` carries on some systems,
 * is accepted, but only on a local filesystem with POSIX lists: an NFSv4 list from another kind of
 * server need not show a named entry's write in the group bits. On macOS, no entry may allow
 * anything, read with `ls -e`, since `ls` marks a list there with `@` instead of `+` when the entry
 * also has an extended attribute. `chain_safe` walks a folder's absolute path as
 * written, from `/` down, and holds when each part is a folder, not a symbolic link, and
 * `entry_safe`; it names on standard error the first part that is not, with its `ls -ldn` line.
 * Each part is checked only after the folder above it, so no other account can change a part once
 * it passed. Given `make`, it first makes each missing part, below a part that passed, with the
 * layout's mode `$mode` and given to `$owner:$group`. A part another install made first gets the
 * same checks. For a private copy, the install also removes group write on the account's
 * own `.local` and `.local/state` folders made under umask 0002. It does not change a link, a
 * world-writable folder or a folder with an access control list.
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
close_group_write() {
  case $d in "$p"/state/handspike-executor|"$p"/handspike-executor) ;; *) return ;; esac
  l=$(ls -ldn -- "$p" 2>/dev/null) || return
  set -- $l
  case $1 in d????w??-?) [ "$3" = "$owner" ] && chmod g-w "$p" ;; esac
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
      if err=$(mkdir -m "$mode" -- "$p" 2>&1); then
        chown -- "$owner:$group" "$p" && chmod "$mode" "$p" || exit 1
      elif [ ! -e "$p" ] && [ ! -L "$p" ]; then
        printf '%s\n' "$err" >&2
        exit 1
      fi
    elif [ "$m" = make ] && [ "$mode" = 0700 ]; then
      close_group_write
    fi
    part_safe "$p" || return 1
  done
}
`;

/**
 * Reads the installed copy as the login account. Arguments: the folder, the file name, the owner's
 * user ID, the layout's mode (`0755` or `0700`), then the words of the hash program, which reads
 * the file on its input. Prints `missing`, `unsafe` when the copy or a folder above it is a
 * symbolic link or not root's or the owner's alone, `unrunnable` when its mode is not the
 * layout's (every account may run a copy at 0755; only the owner may read or run one at 0700), so
 * the Hub installs it again, or the copy's SHA-256.
 */
export const checkScript = String.raw`set -f
d=$1 n=$2 owner=$3 mode=$4
shift 4
${safetyFunctions}
f=$d/$n
if [ ! -e "$f" ] && [ ! -L "$f" ]; then echo missing; exit 0; fi
if [ -L "$f" ] || [ ! -f "$f" ] || ! entry_safe "$f" || ! chain_safe "$d"; then echo unsafe; exit 0; fi
l=$(ls -ldn -- "$f")
case $mode in
  0700) case $l in -rwx------*) ;; *) echo unrunnable; exit 0 ;; esac ;;
  *) case $l in -??x??x??x*) ;; *) echo unrunnable; exit 0 ;; esac ;;
esac
s=$("$@" < "$f") || exit 1
set -- $s
printf '%s\n' "$1"
`;

/**
 * Installs the build, which it reads on its input, as the layout's owner: root, or the login
 * account for a copy in its own state. Arguments: the folder, the file name, the owner's user ID,
 * the owner's group ID, the build's SHA-256, the layout's mode (`0755` or `0700`), then the words
 * of the hash program, which reads a file on its input. It runs with a fixed `PATH`, so no
 * account's own `PATH` chooses a program root runs. Checks the folder and every folder above it,
 * from `/` down, making missing folders and closing group write as described above. It writes to a
 * file `mktemp` makes in the folder, which only the owner can reach; `mktemp` creates it with mode
 * 0600, so a default access control list on the folder grants no other account a hold on it. It
 * checks that file's SHA-256: only the build gets the layout's mode and is renamed into place. The
 * build never sits in a file another account could swap, and nothing it did not write is ever
 * published. A file it leaves part way is removed. Prints `unsafe`
 * and exits 3 when a folder is a symbolic link or not root's or the owner's alone, and `mismatch`
 * and exits 4 when what it read is not the build.
 */
export const installScript = String.raw`set -f
PATH=/usr/sbin:/usr/bin:/sbin:/bin
export PATH
d=$1 n=$2 owner=$3 group=$4 want=$5 mode=$6
shift 6
${safetyFunctions}
umask 077
if ! chain_safe "$d" make; then echo unsafe; exit 3; fi
staged=
trap 'if [ -n "$staged" ]; then rm -f -- "$staged"; fi' EXIT
trap 'exit 1' HUP INT TERM
staged=$(mktemp "$d/.$n.XXXXXXXXXX") || exit 1
cat > "$staged" || exit 1
chown -- "$owner:$group" "$staged" || exit 1
s=$("$@" < "$staged") || exit 1
set -- $s
if [ "$1" != "$want" ]; then echo mismatch; exit 4; fi
chmod "$mode" "$staged" && mv -f -- "$staged" "$d/$n" || exit 1
`;

/** The words of the program that prints the SHA-256 of its input, on each system. */
export function hashProgram(system: 'darwin' | 'linux'): string[] {
  return system === 'darwin' ? ['shasum', '-a', '256'] : ['sha256sum'];
}
