import type { Observed } from './plan.js';

// Scripts for a POSIX shell on the Node, sent over standard input. Each is one brace group, which
// the shell reads to its end before it runs any of it, so a cut-off script does nothing.

type Seen = Exclude<Observed, { blocked: string }>;
export type AccountFact = { remoteLogin: Seen['remoteLogin']; uid: number | null };

const base64 = (text: string) =>
  Buffer.from(text, 'latin1').toString('base64').replaceAll(/.{76}/gu, '$&\n');

/** Asks the starting login who it is, what system this is and what it knows of each account. */
export function probeScript(accounts: readonly string[]): string {
  return `{
printf 'login %s\\n' "$(id -un)"
printf 'uid %s\\n' "$(id -u)"
system=$(uname -s)
printf 'system %s\\n' "$system"
for name in ${accounts.join(' ')}; do
  uid=$(id -u "$name" 2>/dev/null) || uid=missing
  admitted=none
  if [ "$system" = Darwin ]; then
    admitted=unknown
    if dscl . -read /Groups/com.apple.access_ssh RecordName >/dev/null 2>&1; then
      case $(dseditgroup -o checkmember -m "$name" com.apple.access_ssh 2>/dev/null) in
        yes*) admitted=allowed ;;
        no*) admitted=denied ;;
      esac
    elif dscl . -list /Groups >/dev/null 2>&1; then
      admitted=allowed
    fi
  fi
  printf 'account %s %s %s\\n' "$name" "$uid" "$admitted"
done
echo end
}
`;
}

export function readProbe(out: string) {
  const lines = out.split('\n').map((line) => line.split(' '));
  const value = (name: string) => lines.find(([key]) => key === name)?.[1] ?? null;
  const accounts = new Map<string, AccountFact>();
  for (const [key, name, uid, admitted] of lines) {
    if (key === 'account' && name) {
      const known = admitted === 'allowed' || admitted === 'denied' || admitted === 'unknown';
      accounts.set(name, {
        remoteLogin: known ? admitted : null,
        uid: uid && /^\d+$/u.test(uid) ? Number(uid) : null,
      });
    }
  }
  return {
    accounts,
    complete: lines.some(([key]) => key === 'end'),
    login: value('login'),
    system: value('system'),
    uid: value('uid'),
  };
}

/** Reads the running account's key file and the permissions SSH checks before it trusts it. */
export const readScript = `{
[ -n "$HOME" ] && cd "$HOME" 2>/dev/null || { echo 'blocked home'; echo end; exit 0; }
file=.ssh/authorized_keys
printf 'uid %s\\n' "$(id -u)"
printf 'home %s\\n' "$HOME"
printf 'home-mode %s\\n' "$(ls -ld . | cut -c1-10)"
if [ -L .ssh ] || { [ -e .ssh ] && [ ! -d .ssh ]; }; then echo 'blocked folder'
elif [ ! -e .ssh ]; then echo 'file absent'
elif [ ! -r .ssh ] || [ ! -x .ssh ]; then echo 'blocked unreadable'
else
  printf 'folder-mode %s\\n' "$(ls -ld .ssh | cut -c1-10)"
  if [ -L "$file" ] || { [ -e "$file" ] && [ ! -f "$file" ]; }; then echo 'blocked file'
  elif [ ! -e "$file" ]; then echo 'file absent'
  elif [ ! -r "$file" ]; then echo 'blocked unreadable'
  elif [ "$(wc -c < "$file")" -gt 1048576 ]; then echo 'blocked size'
  else
    printf 'file-mode %s\\n' "$(ls -ld "$file" | cut -c1-10)"
    echo content
    base64 < "$file" || exit 1
    echo
  fi
fi
echo end
}
`;

const blocks: Record<string, string> = {
  file: 'Its .ssh/authorized_keys is a symbolic link or not a regular file.',
  folder: 'Its .ssh is a symbolic link or not a directory.',
  home: 'Its home directory cannot be opened.',
  size: 'Its .ssh/authorized_keys is larger than 1 MiB.',
  unreadable: 'Its .ssh/authorized_keys cannot be read.',
};

const othersWrite = (mode: string | undefined) => mode?.[5] === 'w' || mode?.[8] === 'w';

// Turns the permissions that ls prints, such as -rw-r--r--, into 644.
function octal(mode: string): string {
  return [1, 4, 7]
    .map((at) => {
      const [read, write, run = ''] = mode.slice(at, at + 3);
      return (read === 'r' ? 4 : 0) + (write === 'w' ? 2 : 0) + (/[xst]/u.test(run) ? 1 : 0);
    })
    .join('');
}

/** Undefined when the answer was cut off or makes no sense. */
export function readObserved(
  out: string,
): Omit<Seen, 'remoteLogin'> | { blocked: string } | undefined {
  if (!/(?:^|\n)end\n$/u.test(out)) {
    return undefined;
  }
  const [head = '', body] = out.split('\ncontent\n');
  const values = new Map(
    head.split('\n').map((line) => {
      const at = line.indexOf(' ');
      return [line.slice(0, at), line.slice(at + 1)];
    }),
  );
  const blocked = values.get('blocked');
  if (blocked) {
    return { blocked: blocks[blocked] ?? 'Its key file cannot be used.' };
  }
  const home = values.get('home');
  const uid = Number(values.get('uid') ?? Number.NaN);
  if (!home || !Number.isInteger(uid)) {
    return undefined;
  }
  const mode = values.get('file-mode');
  const loose: Seen['loose'] = [];
  if (othersWrite(values.get('home-mode'))) {
    loose.push('home');
  }
  if (othersWrite(values.get('folder-mode'))) {
    loose.push('folder');
  }
  if (othersWrite(mode)) {
    loose.push('file');
  }
  if (body === undefined || !mode) {
    return { file: null, home, loose, mode: null, uid };
  }
  const file = Buffer.from(body.replace(/end\n$/u, ''), 'base64').toString('latin1');
  return { file, home, loose, mode: octal(mode), uid };
}

/** The exit codes of a write that did not happen and left the file as it was. */
export const unwritten: Readonly<Record<number, string>> = {
  41: 'The home directory cannot be opened.',
  42: 'The key file or its folder is now a symbolic link.',
  43: 'The write was refused.',
  44: 'The file changed since it was read.',
  46: 'The account is not the one that was planned.',
};

// Fills a temporary file, named by a shell variable, from the script itself.
const put = (name: string, text: string) =>
  `base64 -d > "$${name}" << 'HANDSPIKE_END' || exit 43\n${base64(text)}\nHANDSPIKE_END`;

/** Null stands for no file, on either side. */
export type Write = { from: string | null; mode: string; to: string | null };
type Owner = Pick<Seen, 'home' | 'uid'>;

/** Replaces the running account's key file as a whole, only while it still holds `from`. */
export function writeScript({ from, mode, to }: Write, { home, uid }: Owner): string {
  return [
    '{',
    'umask 077',
    `[ "$(id -u)" = ${String(uid)} ] || exit 46`,
    `[ "$HOME" = "$(echo ${Buffer.from(home, 'latin1').toString('base64')} | base64 -d)" ] || exit 46`,
    'cd "$HOME" || exit 41',
    'file=.ssh/authorized_keys',
    '[ ! -L .ssh ] && [ ! -L "$file" ] || exit 42',
    '[ -d .ssh ] || mkdir .ssh || exit 43',
    `trap 'rm -f "$old" "$new"' EXIT`,
    "trap 'exit 45' HUP INT TERM",
    'old=$(mktemp .ssh/.handspike.XXXXXX) || exit 43',
    'new=$(mktemp .ssh/.handspike.XXXXXX) || exit 43',
    ...(from === null ? [] : [put('old', from)]),
    ...(to === null ? [] : [put('new', to), `chmod ${mode} "$new" || exit 43`]),
    // Compare last, so little time is left for another program to change the file unseen.
    from === null ? '[ ! -e "$file" ] || exit 44' : 'cmp -s "$old" "$file" || exit 44',
    to === null ? 'rm -f "$file" || exit 43' : 'mv -f "$new" "$file" || exit 43',
    'exit 0',
    '}',
    '',
  ].join('\n');
}
