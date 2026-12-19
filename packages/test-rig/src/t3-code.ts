import type { MachineKind } from './machines.ts';
import { shellWord } from './shipped.ts';

// T3 Code as an operator installs it on a test machine: the official release archive, pinned by
// version and digest, unpacked under the account's home folder with `t3` linked into
// `~/.local/bin`. The rig proofs run this real program against its own data in that home
// folder, never a stand-in and never a T3 Code that a person uses.

export const t3Version = '0.1.16';

const digests: Record<MachineKind, { asset: string; sha256: string }> = {
  linux: {
    asset: `t3-${t3Version}-linux-arm64.tar.gz`,
    sha256: '44663d582c950774ef9fb1507349d96102dd3e71f5b728a88e20acf67b447c04',
  },
  macos: {
    asset: `t3-${t3Version}-darwin-arm64.tar.gz`,
    sha256: 'a9cb55a39c98e7d135e966edccc222a08c7ddba23c950e6730a3e045efd714b1',
  },
};

/** The pinned release archive for a test machine. */
export function t3Release(kind: MachineKind) {
  const { asset, sha256 } = digests[kind];
  return {
    sha256,
    url: `https://github.com/pingdotgg/t3code/releases/download/v${t3Version}/${asset}`,
  };
}

/**
 * Shell that installs the pinned release into `$HOME`, run in a folder of the test's own. It
 * unpacks nothing unless the archive's digest matches.
 */
export function t3InstallScript(kind: MachineKind): string {
  const { url, sha256 } = t3Release(kind);
  const sum = kind === 'linux' ? 'sha256sum' : 'shasum -a 256';
  return [
    'set -e',
    `curl --fail --silent --show-error --location --proto =https --output t3.tar.gz ${shellWord(url)}`,
    `test "$(${sum} t3.tar.gz | cut -d ' ' -f 1)" = ${sha256} || { echo 'T3 Code archive digest differs' >&2; rm t3.tar.gz; exit 1; }`,
    'mkdir -p "$HOME/.local/share/t3" "$HOME/.local/bin"',
    'tar -xzf t3.tar.gz -C "$HOME/.local/share/t3" --strip-components=1',
    'rm t3.tar.gz',
    'ln -sf ../share/t3/t3 "$HOME/.local/bin/t3"',
  ].join('\n');
}

/**
 * Shell that runs a headless T3 Code server on loopback for the account at `$HOME`, with its data
 * in `$HOME/.t3`. Its output, which includes a pairing link, goes nowhere.
 */
export function t3ServeCommand(port: number): string {
  return `exec "$HOME/.local/bin/t3" serve --host 127.0.0.1 --port ${port} >/dev/null 2>&1`;
}

/** Shell that waits up to a minute for the server on `port` to answer. */
export function t3ReadyCommand(port: number): string {
  return `for _ in $(seq 60); do curl --fail --silent --output /dev/null http://127.0.0.1:${port}/.well-known/t3/environment && exit 0; sleep 1; done; exit 1`;
}

/** Prepare the disposable account's private curl file once, outside the recipe and its checks. */
export function t3PrepareReader(port: number): string {
  return [
    'set -e',
    'umask 077',
    'mkdir -p "$HOME/.config/t3"',
    'token=$("$HOME/.local/bin/t3" auth session issue --scope orchestration:read --ttl 10m --token-only 2>/dev/null)',
    'test -n "$token"',
    `printf 'url = "http://127.0.0.1:${port}/api/projects"\\nheader = "Authorization: Bearer %s"\\n' "$token" > "$HOME/.config/t3/projects.curl"`,
  ].join('\n');
}

/** Ask the server for the snapshot using the reader the operator prepared. */
export const t3ProjectsCommand =
  'curl -qfsS --config "$HOME/.config/t3/projects.curl" --request GET --noproxy "*" --max-time 10';
