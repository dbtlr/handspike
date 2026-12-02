import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import { nodeIdentitySchema } from '@handspike/api/identity.js';
import { healthPath } from '@handspike/api/paths.js';
import type { Executor } from '@handspike/engine/executor/executor.js';
import { makeScratchDirectory, scratchRoot } from '@handspike/testing/scratch.js';
import { afterAll, describe, expect, test, vi } from 'vite-plus/test';

import Package from '../../package.json' with { type: 'json' };
import { firstReportSince } from '../actions/adopt.js';
import { authenticateWith, nodeCredentials } from '../database/credentials.js';
import { databaseReadiness, openDatabase } from '../database/open.js';
import { reportRecorder } from '../database/reports.js';
import { hubApp } from '../http/app.js';
import { sshConnect } from '../ssh/connect.js';
import {
  loginOf,
  machineOf,
  rigBuilds,
  rigHost,
  rigKinds,
  rigMachine,
  rigTarget,
} from '../ssh/rig.js';
import type { RigMachine } from '../ssh/rig.js';
import { adopt } from './adopt.js';
import type { AdoptionContext } from './adopt.js';
import type { Declaration } from './declaration.js';
import { adoptionFormulas } from './formulas.js';
import { hubKey } from './hub-key.js';

// Adoption on each machine of the test rig (ssh/rig.ts), which must run, with HANDSPIKE_RIG=1. A
// Hub serves in this process at the Mac's address on the rig's network, so the Agent's reports
// reach it. Each machine is first refused for a declared host key that does not match, which must
// change nothing there; then adopted, checked, and adopted again, which must change nothing. When
// the file ends, it removes what adoption made, so the file can run again on the same rig. Run the
// rig test files one at a time.

vi.setConfig({ hookTimeout: 300_000, testTimeout: 900_000 });

const builds = rigBuilds();
afterAll(() => {
  builds.remove();
});

const hubAccountName = 'handspike';

/** The Mac's address on the rig's network: Tart's gateway, `.1` of the machine's /24. */
function gatewayOf(address: string): string {
  return `${address.split('.').slice(0, 3).join('.')}.1`;
}

/** A Hub serving in this process, over a database of its own, at the rig's gateway. */
function startHub(scratch: string, gateway: string) {
  const database = openDatabase(join(scratch, 'state', 'hub.db'));
  const app = hubApp({
    authenticate: authenticateWith(nodeCredentials(database)),
    readiness: () => databaseReadiness(database),
    recordReport: reportRecorder(database, () => new Date().toISOString()),
    version: Package.version,
  });
  const server = Bun.serve({ fetch: app.fetch, hostname: gateway, port: 0 });
  return {
    database,
    origin: `http://${gateway}:${String(server.port)}`,
    stop: async () => {
      await server.stop(true);
      database.close();
    },
  };
}

async function declarationOf(rig: RigMachine, hubOrigin: string, hostKeys?: readonly string[]) {
  const target = rigTarget(rig);
  return {
    account: rig.user,
    address: rig.address,
    agentPort: 7421,
    bootstrap: loginOf(rig),
    builds: { [target]: await builds.build(target) },
    hostKeys: hostKeys ?? rig.hostKeys,
    hubOrigin,
    node: nodeIdentitySchema.parse(`rig-${rig.kind}`),
    port: rig.port,
    system: rig.kind,
  } satisfies Declaration;
}

async function contextOf(scratch: string, database: AdoptionContext['database']) {
  const sshFolder = join(scratch, 'state', 'ssh');
  return {
    connect: sshConnect(rigHost(scratch)),
    connectionsFolder: join(sshFolder, 'c'),
    database,
    formulas: adoptionFormulas,
    hubKey: await hubKey(rigHost(scratch), sshFolder),
    knownHostsFile: join(sshFolder, 'known_hosts'),
    now: () => new Date().toISOString(),
    version: Package.version,
  } satisfies AdoptionContext;
}

/** Runs `script` with `/bin/sh` through the bootstrap login, as `as`, and answers how it ended. */
async function onMachine(
  rig: RigMachine,
  scratch: string,
  as: 'root' | 'login',
  script: string,
): Promise<{ code: number; stdout: string; stderr: string }> {
  const target = rigTarget(rig);
  const build = await builds.build(target);
  const connection = await sshConnect(rigHost(scratch))(machineOf(rig), loginOf(rig), {
    build: (asked) => (asked === target ? build : undefined),
    folder: join(scratch, `probe-${String(Date.now())}`),
    knownHostsFile: join(scratch, 'probe_known_hosts'),
    version: Package.version,
  });
  try {
    const executor: Executor = await connection.executor(as);
    const ran = await executor.run('/bin/sh', ['-c', script]);
    if (ran === undefined) {
      throw new Error('/bin/sh is not on the machine.');
    }
    return { code: ran.code, stderr: ran.stderr, stdout: ran.stdout };
  } finally {
    await connection.close();
  }
}

/** A sudoers file that lets the managed account run one command without a password. */
const passwordlessRule = '/etc/sudoers.d/zz-handspike-test';

/** Removes what adoption made on the machine, so the rig can be adopted again. */
function cleanupScript(rig: RigMachine): string {
  const user = rig.user;
  const common = `rm -f ${passwordlessRule}
rm -f /home/${user}/.local/bin/handspike-agent /Users/${user}/.local/bin/handspike-agent
rm -rf /home/${user}/.local/state/handspike-agent /Users/${user}/.local/state/handspike-agent
rm -rf /home/${user}/.local/state/handspike /Users/${user}/.local/state/handspike`;
  return rig.kind === 'linux'
    ? `set +e
uid=$(id -u ${user})
sudo -u ${user} XDG_RUNTIME_DIR=/run/user/$uid systemctl --user disable --now dev.handspike.agent.service
rm -f /home/${user}/.config/systemd/user/dev.handspike.agent.service
loginctl disable-linger ${user}
rm -f /etc/sudoers.d/${hubAccountName}
loginctl terminate-user ${hubAccountName}
pkill -KILL -u ${hubAccountName}
sleep 1
userdel -r -f ${hubAccountName}
${common}
true`
    : `set +e
launchctl bootout system/dev.handspike.agent
rm -f /Library/LaunchDaemons/dev.handspike.agent.plist
rm -f /private/etc/sudoers.d/${hubAccountName}
dseditgroup -o edit -d ${hubAccountName} -t user com.apple.access_ssh
pkill -u ${hubAccountName}
dscl . -delete /Users/${hubAccountName}
rm -rf /Users/${hubAccountName}
${common}
true`;
}

describe.each(rigKinds.map((kind) => [kind, rigMachine(kind)] as const))('on %s', (_kind, rig) => {
  if (rig === undefined) {
    test.skip('the rig runs no such machine', () => {});
    return;
  }
  // The file's own scratch folder, which outlives each test: the Hub, its key, and its pins.
  mkdirSync(scratchRoot, { recursive: true });
  const scratch = mkdtempSync(join(scratchRoot, `adopt-rig-${rig.kind}-`));
  const hub = startHub(scratch, gatewayOf(rig.address));
  afterAll(async () => {
    try {
      try {
        await onMachine(rig, scratch, 'root', cleanupScript(rig));
      } finally {
        await hub.stop();
      }
    } finally {
      rmSync(scratch, { force: true, recursive: true });
    }
  });

  test('a declared host key that does not match stops before anything on the machine changes', async () => {
    // A Hub of its own, whose known-hosts file holds no pin for the machine.
    const other = makeScratchDirectory(`adopt-rig-${rig.kind}-refused-`);
    const database = openDatabase(join(other, 'state', 'hub.db'));
    try {
      const wrongKey =
        'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEB';
      const record = await adopt(
        await contextOf(other, database),
        await declarationOf(rig, hub.origin, [wrongKey]),
      );
      expect(record.operations[0]?.status).toBe('failed');
      expect(record.operations[0]?.detail).toMatch(/host key/iu);
      expect(record.operations.slice(1).every((each) => each.status === 'skipped')).toBe(true);
    } finally {
      database.close();
    }
    const account = await onMachine(rig, scratch, 'root', `id ${hubAccountName}`);
    expect(account.code).not.toBe(0);
  });

  test('one adoption ends with a reporting Agent and every operation completed', async () => {
    const startedAt = new Date().toISOString();
    const record = await adopt(
      await contextOf(scratch, hub.database),
      await declarationOf(rig, hub.origin),
    );
    expect(record.operations.map((each) => [each.operation, each.status, each.detail])).toEqual(
      record.operations.map((each) => [each.operation, 'completed', expect.any(String)]),
    );
    const reported = await firstReportSince(hub.database, record.node, startedAt, 120_000);
    expect(reported).toBeDefined();
  });

  test("the managed account cannot write the Hub account's authorized_keys, and its sudo asks for a password", async () => {
    const home = rig.kind === 'linux' ? `/home/${hubAccountName}` : `/Users/${hubAccountName}`;
    const write = await onMachine(
      rig,
      scratch,
      'login',
      `echo extra >> ${home}/.ssh/authorized_keys`,
    );
    expect(write.code).not.toBe(0);
    const sudo = await onMachine(rig, scratch, 'login', 'sudo -k -n true');
    expect(sudo.code).not.toBe(0);
  });

  test('adopting again converges: every operation completes and the Agent still answers', async () => {
    const record = await adopt(
      await contextOf(scratch, hub.database),
      await declarationOf(rig, hub.origin),
    );
    expect(record.operations.every((each) => each.status === 'completed')).toBe(true);
    // The Agent kept running: it still answers at the declared address.
    const health = await fetch(`http://${rig.address}:7421${healthPath}`);
    expect(health.status).toBe(200);
  });

  test('after a revocation, adopting again stops the running Agent, pairs it anew, and it reports again', async () => {
    const declaration = await declarationOf(rig, hub.origin);
    const credentials = nodeCredentials(hub.database);
    const before = credentials.pairingHashes(declaration.node);
    credentials.revoke(declaration.node, new Date().toISOString());
    const record = await adopt(await contextOf(scratch, hub.database), declaration);
    expect(record.operations.map((each) => [each.operation, each.status, each.detail])).toEqual(
      record.operations.map((each) => [each.operation, 'completed', expect.any(String)]),
    );
    const after = credentials.pairingHashes(declaration.node);
    expect(after).toBeDefined();
    expect(after?.agentCredentialSha256).not.toBe(before?.agentCredentialSha256);
    const paired = credentials.node(declaration.node)?.pairedAt ?? '';
    expect(await firstReportSince(hub.database, declaration.node, paired, 120_000)).toBeDefined();
  });

  test('a NOPASSWD rule for one command stops adoption, even when sudo lists rules only with a password', async () => {
    const written = await onMachine(
      rig,
      scratch,
      'root',
      `printf 'Defaults listpw=always\\n${rig.user} ALL=(root) NOPASSWD: /usr/bin/id\\n' > ${passwordlessRule} && chmod 440 ${passwordlessRule} && visudo -c -f ${passwordlessRule}`,
    );
    expect(written.code, written.stderr).toBe(0);
    try {
      const record = await adopt(
        await contextOf(scratch, hub.database),
        await declarationOf(rig, hub.origin),
      );
      const at = record.operations.findIndex((each) =>
        each.operation.startsWith('access.no-passwordless-sudo:'),
      );
      expect(record.operations[at]?.status).toBe('failed');
      expect(record.operations[at]?.detail).toContain('NOPASSWD');
      expect(record.operations.slice(at + 1).every((each) => each.status === 'skipped')).toBe(true);
    } finally {
      await onMachine(rig, scratch, 'root', `rm -f ${passwordlessRule}`);
    }
  });
});
