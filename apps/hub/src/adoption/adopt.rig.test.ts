import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import { nodeIdentitySchema } from '@handspike/api/identity.js';
import { issueServingCertificate } from '@handspike/service/hub-identity.js';
import { runOpenssl } from '@handspike/testing/openssl.js';
import { makeScratchDirectory, scratchRoot } from '@handspike/testing/scratch.js';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vite-plus/test';

import Package from '../../package.json' with { type: 'json' };
import { adoptionState, firstReportSince } from '../actions/adopt.js';
import { authenticateWith, nodeCredentials } from '../database/credentials.js';
import { databaseReadiness, openDatabase } from '../database/open.js';
import { pairingRequests } from '../database/pairing-requests.js';
import { reportRecorder } from '../database/reports.js';
import { hubApp } from '../http/app.js';
import { sshConnect } from '../ssh/connect.js';
import {
  loginOf,
  onRigMachine,
  openRigShell,
  rigAgentAnswers,
  rigBuilds,
  rigCleanupScript,
  rigGateway,
  rigHost,
  rigKinds,
  rigMachine,
  rigTarget,
} from '../ssh/rig.js';
import type { RigMachine } from '../ssh/rig.js';
import { hubTrustAnchor } from '../store/trust-anchor.js';
import { hubBuilds } from '../update/builds.js';
import { adopt } from './adopt.js';
import type { AdoptionContext } from './adopt.js';
import type { Declaration } from './declaration.js';
import { hubAccount } from './declaration.js';
import { adoptionFormulas } from './formulas.js';
import { hubKey, hubKeyComment } from './hub-key.js';

// Adoption on each machine of the test rig (ssh/rig.ts), which must run, with HANDSPIKE_RIG=1, in
// both arrangements: first as the one account the rig's `user` is, with no pattern, then under the
// server pattern. Each arrangement has a Hub of its own, serving in this process at the Mac's
// address on the rig's network, so the Agent's reports reach it, and ends by removing what
// adoption made, so the next one, and the file, can run again on the same rig. Run the rig test
// files one at a time.

vi.setConfig({ hookTimeout: 300_000, testTimeout: 900_000 });

const builds = rigBuilds();
afterAll(() => {
  builds.remove();
});

const now = () => new Date().toISOString();

/** The port the declarations name, which the Agent takes on the machine's loopback address. */
const agentPort = 7421;

/**
 * A Hub serving in this process, over a database of its own, at the rig's gateway: only TLS, with
 * a serving certificate its trust anchor signed for the gateway, and the pairing exchange,
 * as `serve` serves.
 */
async function startHub(scratch: string, gateway: string) {
  const database = openDatabase(join(scratch, 'state', 'hub.db'));
  const anchor = await hubTrustAnchor(database, runOpenssl);
  const serving = await issueServingCertificate({
    anchor,
    names: [gateway],
    run: runOpenssl,
    workFolder: scratch,
  });
  const app = hubApp({
    authenticate: authenticateWith(nodeCredentials(database)),
    pairing: { anchor: anchor.certificate, now, requests: pairingRequests(database) },
    readiness: () => databaseReadiness(database),
    recordReport: reportRecorder(database, now),
    version: Package.version,
  });
  const server = Bun.serve({
    fetch: app.fetch,
    hostname: gateway,
    port: 0,
    tls: { cert: serving.cert, key: serving.key },
  });
  return {
    database,
    origin: `https://${gateway}:${String(server.port)}`,
    stop: async () => {
      await server.stop(true);
      database.close();
    },
  };
}

async function declarationOf(
  rig: RigMachine,
  hubOrigin: string,
  serverPattern: boolean,
  hostKeys?: readonly string[],
) {
  await builds.build(rigTarget(rig));
  return {
    account: rig.user,
    address: rig.address,
    agentPort,
    bootstrap: loginOf(rig),
    hostKeys: hostKeys ?? rig.hostKeys,
    hubOrigin,
    node: nodeIdentitySchema.parse(`rig-${rig.kind}`),
    port: rig.port,
    serverPattern,
    system: rig.kind,
  } satisfies Declaration;
}

async function contextOf(scratch: string, database: AdoptionContext['database']) {
  const sshFolder = join(scratch, 'state', 'ssh');
  return {
    builds: hubBuilds(builds.folder(), Package.version),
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
async function onMachine(rig: RigMachine, scratch: string, as: 'root' | 'login', script: string) {
  return onRigMachine(rig, { builds, folder: scratch }, as, script);
}

/**
 * Runs `script` as the login account through that account's own copy of the executor, so the
 * probe itself installs nothing of root's.
 */
async function asAccount(rig: RigMachine, scratch: string, script: string) {
  return onRigMachine(rig, { builds, copy: 'login', folder: scratch }, 'login', script);
}

/** Whether the Agent answers its health call on the machine's loopback address. */
async function agentAnswers(rig: RigMachine): Promise<boolean> {
  return rigAgentAnswers(rig, agentPort);
}

/** Waits up to `ms` for `condition`, looking every half second. */
async function eventually(condition: () => Promise<boolean>, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- each look waits for the one before.
    if (await condition()) {
      return true;
    }
    // oxlint-disable-next-line eslint/no-await-in-loop -- the wait between looks.
    await Bun.sleep(500);
  }
  return false;
}

/** A key the account's owner authorized before adoption, which adoption must keep. */
const personKey =
  'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgIC person@example.com';

/** A sudoers file that lets the managed account run one command without a password. */
const passwordlessRule = '/etc/sudoers.d/zz-handspike-test';

/** Root's checked copy of the executor, which only the server pattern installs. */
const rootCopy = '/usr/local/libexec/handspike/handspike-agent';

/** A Hub and its scratch folder for one arrangement on one machine, removed with what it made. */
function arrangement(rig: RigMachine, name: string) {
  mkdirSync(scratchRoot, { recursive: true });
  const scratch = mkdtempSync(join(scratchRoot, `adopt-rig-${rig.kind}-${name}-`));
  // The Hub starts before the arrangement's first test, since making its anchor runs openssl.
  let started: Awaited<ReturnType<typeof startHub>> | undefined;
  const running = () => {
    if (started === undefined) {
      throw new Error('The Hub of this arrangement has not started.');
    }
    return started;
  };
  beforeAll(async () => {
    started = await startHub(scratch, rigGateway(rig));
  });
  afterAll(async () => {
    try {
      try {
        await onMachine(
          rig,
          scratch,
          'root',
          `${rigCleanupScript(rig)}\nrm -f ${passwordlessRule}\nrm -rf /usr/local/libexec/handspike`,
        );
      } finally {
        await started?.stop();
      }
    } finally {
      rmSync(scratch, { force: true, recursive: true });
    }
  });
  const hub = {
    get database() {
      return running().database;
    },
    get origin() {
      return running().origin;
    },
  };
  return { hub, scratch };
}

describe.each(rigKinds.map((kind) => [kind, rigMachine(kind)] as const))('on %s', (_kind, rig) => {
  if (rig === undefined) {
    test.skip('the rig runs no such machine', () => {});
    return;
  }

  describe('as one account, with no pattern', () => {
    const { hub, scratch } = arrangement(rig, 'account');
    const withoutPersonKey = `keys="$HOME/.ssh/authorized_keys"
if [ -f "$keys" ]; then
  grep -vxF '${personKey}' "$keys" >"$keys.kept"
  cat "$keys.kept" >"$keys"
  rm "$keys.kept"
fi`;
    const authorizedKeys = async () => {
      const read = await asAccount(rig, scratch, 'cat "$HOME/.ssh/authorized_keys"');
      expect(read.code, read.stderr).toBe(0);
      return read.stdout.split('\n');
    };
    afterAll(async () => {
      await asAccount(rig, scratch, withoutPersonKey);
    });

    test('a first adoption cleans the machine of earlier runs, and the account has a key of its own', async () => {
      const cleaned = await onMachine(
        rig,
        scratch,
        'root',
        `${rigCleanupScript(rig)}\nrm -rf /usr/local/libexec/handspike`,
      );
      expect(cleaned.code, cleaned.stderr).toBe(0);
      const seeded = await asAccount(
        rig,
        scratch,
        `${withoutPersonKey}
umask 077
mkdir -p "$HOME/.ssh" && echo '${personKey}' >>"$HOME/.ssh/authorized_keys"`,
      );
      expect(seeded.code, seeded.stderr).toBe(0);
      expect(await authorizedKeys()).toContain(personKey);
    });

    test('the Hub logs in as the account alone, makes no other account, takes no root, and pairs the Agent', async () => {
      const startedAt = new Date().toISOString();
      const record = await adopt(
        await contextOf(scratch, hub.database),
        await declarationOf(rig, hub.origin, false),
      );
      expect(record.operations.map((each) => [each.operation, each.status, each.detail])).toEqual(
        record.operations.map((each) => [each.operation, 'completed', expect.any(String)]),
      );
      expect(new Set(record.operations.map((each) => each.account))).toEqual(new Set([rig.user]));
      expect(nodeCredentials(hub.database).pairingHashes(record.node)).toBeDefined();
      // The Hub's key joined the one the account already had.
      const keys = await authorizedKeys();
      expect(keys).toContain(personKey);
      expect(keys.some((line) => line.endsWith(` ${hubKeyComment}`))).toBe(true);
      // No account of the Hub's, no copy of root's, and the account's sudo is as it was, seen
      // through the account's own copy, which installs nothing of root's.
      expect((await asAccount(rig, scratch, `id ${hubAccount}`)).code).not.toBe(0);
      expect((await asAccount(rig, scratch, `test -e ${rootCopy}`)).code).not.toBe(0);
      expect((await asAccount(rig, scratch, 'sudo -k -n true')).code).not.toBe(0);
      // The account's own copy of the executor is its alone.
      const own = await asAccount(
        rig,
        scratch,
        'ls -ln "$HOME/.local/state/handspike-executor/handspike-agent"',
      );
      expect(own.stdout).toMatch(/^-rwx------ /u);

      if (rig.kind === 'linux') {
        // The account turned its own lingering on, so the Agent runs and reports.
        expect(record.startsAtNextLogin).toBe(false);
        const service = record.operations.find((each) => each.formula === 'agent.service');
        expect(service?.detail).not.toMatch(/lingering is off/u);
        expect(await firstReportSince(hub.database, record.node, startedAt, 120_000)).toBeDefined();
        expect(await adoptionState(hub.database, record, 0)).toMatchObject({ kind: 'reported' });
      } else {
        // The rig's account has no desktop session: the Agent is paired and in place, and starts at
        // the account's next login, so the Hub reports it awaiting its first report, at once.
        expect(record.startsAtNextLogin).toBe(true);
        expect(await adoptionState(hub.database, record, 120_000)).toEqual({
          kind: 'awaiting-first-report',
        });
        const agent = await asAccount(
          rig,
          scratch,
          'test -f "$HOME/Library/LaunchAgents/dev.handspike.agent.plist"',
        );
        expect(agent.code).toBe(0);
        expect(await agentAnswers(rig)).toBe(false);

        // No desktop login on this headless rig. Ask launchd to load a copy of the installed job
        // in the account's background session instead. This tests startup and reporting under
        // the original pairing, not discovery of the file at desktop login.
        const shell = await openRigShell({ builds, copy: 'login', folder: scratch, rig });
        try {
          const loaded = await shell.run(
            'login',
            `set -e
job="$HOME/.local/state/handspike-agent/background.plist"
cp "$HOME/Library/LaunchAgents/dev.handspike.agent.plist" "$job"
plutil -insert LimitLoadToSessionType -string Background "$job"
launchctl bootstrap user/$(id -u) "$job"`,
          );
          expect(loaded.code, loaded.stderr).toBe(0);
          try {
            expect(
              await firstReportSince(hub.database, record.node, startedAt, 60_000),
            ).toBeDefined();
            expect(await adoptionState(hub.database, record, 0)).toMatchObject({
              kind: 'reported',
            });
          } finally {
            const stopped = await shell.run(
              'login',
              'launchctl bootout user/$(id -u)/dev.handspike.agent',
            );
            expect(stopped.code, stopped.stderr).toBe(0);
          }
          expect(await eventually(async () => !(await agentAnswers(rig)), 30_000)).toBe(true);
        } finally {
          await shell.close();
        }
      }
    });

    test('adopting again converges: every operation completes, and nothing needs adopting twice', async () => {
      const record = await adopt(
        await contextOf(scratch, hub.database),
        await declarationOf(rig, hub.origin, false),
      );
      expect(record.operations.every((each) => each.status === 'completed')).toBe(true);
      expect(await agentAnswers(rig)).toBe(rig.kind === 'linux');
    });

    test.runIf(rig.kind === 'linux')(
      'when the account has no session left and does not linger, the Agent goes offline, and catches up when the account returns',
      async () => {
        const node = nodeIdentitySchema.parse(`rig-${rig.kind}`);
        const off = await asAccount(rig, scratch, 'loginctl disable-linger');
        expect(off.code, off.stderr).toBe(0);
        // End every session of the account from outside them, a moment after this call returns.
        const ended = await onMachine(
          rig,
          scratch,
          'root',
          `nohup setsid sh -c 'sleep 2; loginctl terminate-user ${rig.user}' >/dev/null 2>&1 &`,
        );
        expect(ended.code, ended.stderr).toBe(0);
        expect(await eventually(async () => !(await agentAnswers(rig)), 60_000)).toBe(true);

        // The account logs in again: its user manager starts the Agent, which reports.
        const returnedAt = new Date().toISOString();
        const shell = await openRigShell({ builds, copy: 'login', folder: scratch, rig });
        try {
          await shell.run('login', 'true');
          expect(await firstReportSince(hub.database, node, returnedAt, 120_000)).toBeDefined();
          expect(await agentAnswers(rig)).toBe(true);
        } finally {
          await shell.close();
        }
      },
    );
  });

  describe('under the server pattern', () => {
    const { hub, scratch } = arrangement(rig, 'server');

    test('a first adoption cleans the machine of the arrangement before it', async () => {
      const cleaned = await onMachine(rig, scratch, 'root', rigCleanupScript(rig));
      expect(cleaned.code, cleaned.stderr).toBe(0);
    });

    test('a declared host key that does not match stops before anything on the machine changes', async () => {
      // A Hub of its own, whose known-hosts file holds no pin for the machine.
      const other = makeScratchDirectory(`adopt-rig-${rig.kind}-refused-`);
      const database = openDatabase(join(other, 'state', 'hub.db'));
      try {
        // A Hub that has served, since adoption refuses one with no trust anchor before it starts.
        await hubTrustAnchor(database, runOpenssl);
        const wrongKey =
          'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEB';
        const record = await adopt(
          await contextOf(other, database),
          await declarationOf(rig, hub.origin, true, [wrongKey]),
        );
        expect(record.operations[0]?.status).toBe('failed');
        expect(record.operations[0]?.detail).toMatch(/host key/iu);
        expect(record.operations.slice(1).every((each) => each.status === 'skipped')).toBe(true);
      } finally {
        database.close();
      }
      const account = await onMachine(rig, scratch, 'root', `id ${hubAccount}`);
      expect(account.code).not.toBe(0);
    });

    test('one adoption ends with a reporting Agent and every operation completed', async () => {
      const startedAt = new Date().toISOString();
      const record = await adopt(
        await contextOf(scratch, hub.database),
        await declarationOf(rig, hub.origin, true),
      );
      expect(record.operations.map((each) => [each.operation, each.status, each.detail])).toEqual(
        record.operations.map((each) => [each.operation, 'completed', expect.any(String)]),
      );
      expect(record.startsAtNextLogin).toBe(false);
      const reported = await firstReportSince(hub.database, record.node, startedAt, 120_000);
      expect(reported).toBeDefined();
    });

    test("the managed account cannot write the Hub account's authorized_keys, and its sudo asks for a password", async () => {
      const home = rig.kind === 'linux' ? `/home/${hubAccount}` : `/Users/${hubAccount}`;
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
        await declarationOf(rig, hub.origin, true),
      );
      expect(record.operations.every((each) => each.status === 'completed')).toBe(true);
      // The Agent kept running: it still answers on the machine's loopback address.
      expect(await agentAnswers(rig)).toBe(true);
    });

    test('after a revocation, adopting again stops the running Agent, pairs it anew, and it reports again', async () => {
      const declaration = await declarationOf(rig, hub.origin, true);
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
          await declarationOf(rig, hub.origin, true),
        );
        const at = record.operations.findIndex((each) =>
          each.operation.startsWith('access.no-passwordless-sudo:'),
        );
        expect(record.operations[at]?.status).toBe('failed');
        expect(record.operations[at]?.detail).toContain('NOPASSWD');
        expect(record.operations.slice(at + 1).every((each) => each.status === 'skipped')).toBe(
          true,
        );
      } finally {
        await onMachine(rig, scratch, 'root', `rm -f ${passwordlessRule}`);
      }
    });
  });
});
