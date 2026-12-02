import type { BuildTarget } from './connection.js';

// Reading a machine's build target (ADR-0045, ADR-0041) before the build is in place: one fixed
// script through the login account's shell, and a pure mapping from its answer to a target.

/** What the probe reads from the machine. */
export type TargetProbe = {
  /** `uname -s`, such as `Linux` or `Darwin`. */
  os: string;
  /** `uname -m`, such as `x86_64`, `aarch64`, or `arm64`. */
  arch: string;
  /** Whether the C library is musl. Read on Linux only. */
  musl: boolean;
  /** Whether the CPU has AVX2, which every x64 build but the baseline one needs. */
  avx2: boolean;
};

/**
 * The probe, a POSIX `sh` script that prints four lines: the system, the machine, `musl` or
 * `other`, and `avx2` or `none`. It reads the C library from `ldd`, and from the musl loader only when `ldd` names neither,
 * and the CPU's features from `/proc/cpuinfo` on Linux and `sysctl` on macOS.
 */
export const targetProbeScript = [
  'uname -s',
  'uname -m',
  // `ldd` names the C library the system runs on; a musl loader alone may sit beside glibc, as
  // Debian's musl package installs one, so it decides only when `ldd` names neither.
  'l=$(ldd --version 2>&1); case $l in *musl*) echo musl ;; *GLIBC*|*glibc*|*"GNU libc"*) echo other ;; *) if ls /lib/ld-musl-* >/dev/null 2>&1; then echo musl; else echo other; fi ;; esac',
  'if grep -qw avx2 /proc/cpuinfo 2>/dev/null || sysctl -n machdep.cpu.leaf7_features 2>/dev/null | grep -qw AVX2; then echo avx2; else echo none; fi',
].join('\n');

/** The probe's answer, or undefined when its output is not the four lines it prints. */
export function parseTargetProbe(output: string): TargetProbe | undefined {
  const lines = output.split('\n').map((line) => line.trim());
  const [os, arch, libc, cpu] = lines;
  if (
    os === undefined ||
    arch === undefined ||
    os === '' ||
    arch === '' ||
    (libc !== 'musl' && libc !== 'other') ||
    (cpu !== 'avx2' && cpu !== 'none')
  ) {
    return undefined;
  }
  return { arch, avx2: cpu === 'avx2', musl: libc === 'musl', os };
}

/** The architecture as build targets name it, from `uname -m`. */
function architectureOf(machine: string): 'arm64' | 'x64' | undefined {
  if (machine === 'x86_64' || machine === 'amd64') {
    return 'x64';
  }
  if (machine === 'aarch64' || machine === 'arm64') {
    return 'arm64';
  }
  return undefined;
}

/** The build target for what the probe read, or undefined when handspike builds none for it. */
export function buildTargetOf(probe: TargetProbe): BuildTarget | undefined {
  const arch = architectureOf(probe.arch);
  if (probe.os === 'Darwin') {
    if (arch === 'arm64') {
      return 'darwin-arm64';
    }
    // Bun's darwin-x64 build needs AVX2, and handspike builds no baseline one for macOS.
    return arch === 'x64' && probe.avx2 ? 'darwin-x64' : undefined;
  }
  if (probe.os !== 'Linux') {
    return undefined;
  }
  if (arch === 'arm64') {
    return probe.musl ? 'linux-arm64-musl' : 'linux-arm64';
  }
  if (arch === 'x64') {
    if (probe.musl) {
      // handspike builds no baseline musl build.
      return probe.avx2 ? 'linux-x64-musl' : undefined;
    }
    return probe.avx2 ? 'linux-x64' : 'linux-x64-baseline';
  }
  return undefined;
}

/** The operating system a build target runs on. */
export function targetSystem(target: BuildTarget): 'darwin' | 'linux' {
  return target.startsWith('darwin-') ? 'darwin' : 'linux';
}
