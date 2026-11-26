import { isAbsolute, relative } from 'node:path';

import type { Machine, Rig } from './state.ts';

/** A path relative to `cwd` when it lies inside it, so printed commands stay short. */
function shown(path: string, cwd: string): string {
  const rel = relative(cwd, path);
  return rel === '' || rel.startsWith('..') || isAbsolute(rel) ? path : rel;
}

function machineBlock(machine: Machine, knownHostsFile: string, cwd: string): string {
  const [firstKey = '(none)', ...otherKeys] = machine.hostKeys;
  const lines = [
    `${machine.name} (${machine.kind})`,
    `  address   ${machine.address}:${machine.port}`,
    `  user      ${machine.user}`,
    `  password  ${shown(machine.passwordFile, cwd)}`,
    `  host keys ${firstKey}`,
    ...otherKeys.map((key) => `            ${key}`),
    `  ssh       SSH_ASKPASS=${shown(machine.askpassFile, cwd)} SSH_ASKPASS_REQUIRE=force ssh -o UserKnownHostsFile=${shown(knownHostsFile, cwd)} -o PubkeyAuthentication=no ${machine.user}@${machine.address}`,
  ];
  return lines.join('\n');
}

/** How to reach each test machine, one block per machine. */
export function formatRig(rig: Rig, cwd: string): string {
  return `${rig.machines.map((machine) => machineBlock(machine, rig.knownHostsFile, cwd)).join('\n\n')}\n`;
}
