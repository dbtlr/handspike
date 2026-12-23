import type { MachineKind } from './machines.ts';
import { shellWord } from './shipped.ts';

// uv, rustup and Codex as an operator installs them on a test machine: the official release archive
// or installer, pinned by version and digest, put into the account's home folder (`~/.local/bin` for
// uv and Codex, `~/.cargo/bin` for rustup). The recipe checks in `docs/fleet-configuration.md`
// recognize the messages of exactly these versions of uv and rustup. rustup installs no toolchain
// here: the fleet's recipe does.

export const uvVersion = '0.14.0';
export const rustupVersion = '1.29.4';
export const codexVersion = '0.180.0';

const uvDigests: Record<MachineKind, { asset: string; sha256: string }> = {
  linux: {
    asset: 'uv-aarch64-unknown-linux-gnu.tar.gz',
    sha256: '8c02faed8eca1fba99194a9ee56c4795ff78d894bb28559cc2898257d7a88fef',
  },
  macos: {
    asset: 'uv-aarch64-apple-darwin.tar.gz',
    sha256: '9f29a3f22aff771cb5695eb5e3f77e359177e6d09ea0278b0aa3928ec6b63fb1',
  },
};

const rustupDigests: Record<MachineKind, { target: string; sha256: string }> = {
  linux: {
    sha256: '62688ed6e38d7331725d3d7d6029811188350be85d74f07f6edf22929a8a9125',
    target: 'aarch64-unknown-linux-gnu',
  },
  macos: {
    sha256: '217d1f3386b158fa54c14e234bf59b060abfb955d511e2603e94ace0467796f8',
    target: 'aarch64-apple-darwin',
  },
};

const codexDigests: Record<MachineKind, { target: string; sha256: string }> = {
  linux: {
    sha256: '4ed8e88d543f90fb5d695303f739f3ec50a515cf1d8cf04f6c24e3d5c9b7409c',
    target: 'aarch64-unknown-linux-musl',
  },
  macos: {
    sha256: '831d567bcae971710c6f8ea876dc25c386d25b1f4c9149fad421e506ab5ade8a',
    target: 'aarch64-apple-darwin',
  },
};

/** The pinned uv release archive for a test machine. */
export function uvRelease(kind: MachineKind) {
  const { asset, sha256 } = uvDigests[kind];
  return {
    sha256,
    url: `https://github.com/astral-sh/uv/releases/download/${uvVersion}/${asset}`,
  };
}

/** The pinned rustup installer for a test machine. */
export function rustupRelease(kind: MachineKind) {
  const { target, sha256 } = rustupDigests[kind];
  return {
    sha256,
    url: `https://static.rust-lang.org/rustup/archive/${rustupVersion}/${target}/rustup-init`,
  };
}

const sumOf = (kind: MachineKind) => (kind === 'linux' ? 'sha256sum' : 'shasum -a 256');

/**
 * Shell that installs the pinned uv into `$HOME/.local/bin`, run in a folder of the test's own.
 * It unpacks nothing unless the archive's digest matches.
 */
export function uvInstallScript(kind: MachineKind): string {
  const { url, sha256 } = uvRelease(kind);
  return [
    'set -e',
    `curl --fail --silent --show-error --location --proto =https --output uv.tar.gz ${shellWord(url)}`,
    `test "$(${sumOf(kind)} uv.tar.gz | cut -d ' ' -f 1)" = ${sha256} || { echo 'uv archive digest differs' >&2; rm uv.tar.gz; exit 1; }`,
    'mkdir -p "$HOME/.local/bin"',
    'tar -xzf uv.tar.gz -C "$HOME/.local/bin" --strip-components=1',
    'rm uv.tar.gz',
  ].join('\n');
}

/**
 * Shell that installs the pinned rustup into `$HOME/.cargo/bin` with no toolchain and no change
 * to the account's shell files, run in a folder of the test's own. It runs nothing unless the
 * installer's digest matches.
 */
export function rustupInstallScript(kind: MachineKind): string {
  const { url, sha256 } = rustupRelease(kind);
  return [
    'set -e',
    `curl --fail --silent --show-error --location --proto =https --output rustup-init ${shellWord(url)}`,
    `test "$(${sumOf(kind)} rustup-init | cut -d ' ' -f 1)" = ${sha256} || { echo 'rustup installer digest differs' >&2; rm rustup-init; exit 1; }`,
    'chmod 700 rustup-init',
    './rustup-init -y --no-modify-path --default-toolchain none --profile minimal >/dev/null 2>&1',
    'rm rustup-init',
  ].join('\n');
}

/** The pinned Codex release archive for a test machine. */
export function codexRelease(kind: MachineKind) {
  const { target, sha256 } = codexDigests[kind];
  return {
    program: `codex-${target}`,
    sha256,
    url: `https://github.com/openai/codex/releases/download/rust-v${codexVersion}/codex-${target}.tar.gz`,
  };
}

/**
 * Shell that installs the pinned Codex into `$HOME/.local/bin`, run in a folder of the test's own.
 * It unpacks nothing unless the archive's digest matches. It signs in to no account.
 */
export function codexInstallScript(kind: MachineKind): string {
  const { program, sha256, url } = codexRelease(kind);
  return [
    'set -e',
    `curl --fail --silent --show-error --location --proto =https --output codex.tar.gz ${shellWord(url)}`,
    `test "$(${sumOf(kind)} codex.tar.gz | cut -d ' ' -f 1)" = ${sha256} || { echo 'Codex archive digest differs' >&2; rm codex.tar.gz; exit 1; }`,
    `tar -xzf codex.tar.gz ${program}`,
    'mkdir -p "$HOME/.local/bin"',
    `mv ${program} "$HOME/.local/bin/codex"`,
    'rm codex.tar.gz',
  ].join('\n');
}
