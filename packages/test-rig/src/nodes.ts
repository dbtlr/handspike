import { miseInstaller } from '@handspike/engine/packages/setup.js';
import { z } from 'zod';

import type { Machine } from './index.js';
import { compile, shellWord } from './shipped.js';
import type { CommandResult, Guest, GuestProgram } from './shipped.js';

// Guest setup shared by the rig proofs that run a managed account in `home` of the guest folder:
// the operator's pinned mise, the compiled Agent and CLI, and a Node paired by approval with its
// Agent left serving. Each step throws with the command's output when it fails.

const must = (result: CommandResult, what: string) => {
  if (result.code !== 0) {
    throw new Error(`${what} exited ${String(result.code)}: ${result.stderr} ${result.stdout}`);
  }
  return result.stdout;
};

/** Installs the pinned mise release into `home/.local/bin` of the guest folder, outside Handspike. */
export async function installMise(guest: Guest, machine: Machine) {
  const sum = machine.kind === 'linux' ? 'sha256sum' : 'shasum -a 256';
  const fetched = must(
    await guest.run(
      `curl --fail --silent --show-error --location --proto =https --output install.sh ${shellWord(miseInstaller.url)} && ${sum} install.sh`,
    ),
    'The mise installer download',
  );
  if (fetched.split(' ')[0] !== miseInstaller.sha256) {
    throw new Error('The mise installer digest differs from the pinned one.');
  }
  must(
    await guest.run(
      `mkdir -p home && env -i HOME="$PWD/home" PATH=/usr/bin:/bin MISE_INSTALL_PATH="$PWD/home/.local/bin/mise" MISE_VERSION=${miseInstaller.version} /bin/sh install.sh && rm install.sh`,
    ),
    'The mise install',
  );
}

/** Compiles the Agent and the CLI for the guest into `scratch` and uploads them to its folder. */
export async function uploadPrograms(guest: Guest, machine: Machine, scratch: string) {
  for (const [program, binary] of [
    ['agent', 'handspike-agent'],
    ['cli', 'handspike'],
  ] as const) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- compile and upload one at a time.
    const built = await compile(program, machine, scratch);
    must(
      // oxlint-disable-next-line eslint/no-await-in-loop -- one upload at a time.
      await guest.run(`umask 077; cat > ${binary} && chmod 700 ${binary}`, Bun.file(built)),
      `The ${binary} upload`,
    );
  }
}

/**
 * Pairs `node` with the Hub at `origin` by approval, which `approve` gives on the Hub, then leaves
 * its Agent serving on the guest's loopback with a 10-second check-in.
 */
export async function pairAndServe(
  guest: Guest,
  origin: string,
  node: string,
  approve: (code: string) => Promise<CommandResult>,
): Promise<GuestProgram> {
  const pair = (extra: string) =>
    guest.run(
      `HOME="$PWD/home" ./handspike-agent pair --hub ${shellWord(origin)} --node ${node} --state "$PWD/state" ${extra}`,
    );
  const request = must(await pair('--no-wait'), 'The pairing request');
  const asked = z.object({ code: z.string() }).parse(JSON.parse(request));
  must(await approve(asked.code), 'The approval');
  must(await pair(''), 'The pairing');
  return serveAgent(guest);
}

/** Leaves the Agent of a paired guest serving, as `pairAndServe` does, such as after a stop. */
export const serveAgent = (guest: Guest): GuestProgram =>
  guest.leave(
    'HOME="$PWD/home" exec ./handspike-agent serve --listen 127.0.0.1:0 --state "$PWD/state" --check-in-interval 10',
  );
