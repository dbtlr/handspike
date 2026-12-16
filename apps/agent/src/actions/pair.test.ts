import { X509Certificate } from 'node:crypto';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  authorizationHeaderName,
  credentialHash,
  newCredential,
} from '@handspike/api/credential.js';
import { nodeIdentitySchema } from '@handspike/api/identity.js';
import {
  approvalProof,
  newPairingCode,
  noPairingRequestCode,
  pairingRequestSchema,
  pairingRequestsFullCode,
  pairingSignature,
  sha256OfDer,
} from '@handspike/api/pairing.js';
import type { PairingCode, PairingRequest } from '@handspike/api/pairing.js';
import { pairingAnchorPath, pairingRequestsPath } from '@handspike/api/paths.js';
import { versionHeader } from '@handspike/api/version.js';
import { packageFormula } from '@handspike/engine/formulas/packages.js';
import { issueServingCertificate } from '@handspike/service/hub-identity.js';
import { scanFolder, textsHolding } from '@handspike/testing/leaks.js';
import { runOpenssl } from '@handspike/testing/openssl.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { mockProcess } from '@loomcli/testing';
import type { MockFields } from '@loomcli/testing';
import { afterEach, beforeEach, expect, test } from 'vite-plus/test';

import Package from '../../package.json' with { type: 'json' };
import { agent } from '../application.js';
import { otherAnchor, serveStandInHub, testAnchor } from '../stand-in-hub.js';
import type { StandInHub } from '../stand-in-hub.js';
import { pairingOf, readCredentials, withPairing, writeCredentials } from '../state/credentials.js';
import { agentStatePaths, lockStateFolder, prepareStateFolder } from '../state/folder.js';
import { openKeptStore } from '../state/kept.js';
import { readPairingRequestFile, writePairingRequestFile } from '../state/pairing-request.js';
import type { PairingRequestFile } from '../state/pairing-request.js';

// The Agent's `pair` (ADR-0053) against a stand-in Hub that serves real TLS on the loopback under
// a trust anchor. The stand-in plays the operator too: when it approves, it reads the pairing code
// from the pairing request file, as an operator reads it from the Agent's screen, and checks the
// signature with its own anchor, as the Hub does.

const uid = process.getuid?.() ?? 0;
const nodeA = nodeIdentitySchema.parse('node-a');
const minute = 60 * 1000;
let scratch = '';
let home = '';
let state = '';
let cliFile = '';

beforeEach(() => {
  scratch = makeScratchDirectory('agent-pair');
  home = join(scratch, 'home');
  state = join(scratch, 'state');
  cliFile = join(home, '.local', 'state', 'handspike', 'credential.json');
});

const requestFile = (): string => agentStatePaths(state).pairingRequest;

// What the stand-in answers a read of the pairing request with.
type ReadAnswer =
  | 'pending'
  | 'approve'
  | 'approve-wrong-proof'
  | 'refused'
  | 'expired'
  | 'not-held'
  | 'version-unsupported';

type PairingHub = StandInHub & {
  /** Every request the stand-in received, with its headers and body as text. */
  readonly seen: { method: string; path: string; headers: Headers; body: string }[];
  readonly posted: PairingRequest[];
  /** The answers the next reads get, in turn; the last is kept. */
  reads: ReadAnswer[];
  /** What a post gets: the answer of a pending pairing request, or a refusal. */
  post: 'pending' | 'full' | 'version-unsupported';
  /** What the anchor call answers: the stand-in's own anchor, or another certificate. */
  servedAnchor: string | undefined;
  /** The Hub credential the stand-in makes at approval, whose hash it answers. */
  readonly hubCredential: string;
};

let hubs: StandInHub[] = [];

afterEach(async () => {
  await Promise.all(hubs.map(async (hub) => hub.stop()));
  hubs = [];
});

const pendingUntil = (): string => new Date(Date.now() + 15 * minute).toISOString();

const refusal426 = () =>
  Response.json(
    {
      accepted: { from: '9.0.0', to: '9.1.0' },
      code: 'version_unsupported',
      receiver: 'hub/9.1.0',
      remedy: 'Bring the Agent to the Hub’s version.',
      sender: `agent/${Package.version}`,
    },
    { status: 426 },
  );

// The code the operator would read from the Agent's screen, taken from the pairing request file.
const codeOnScreen = (): PairingCode | undefined =>
  readPairingRequestFile(requestFile(), process.platform)?.code;

async function pairingHub(
  options: { readonly signedBy?: Awaited<ReturnType<typeof otherAnchor>> } = {},
): Promise<PairingHub> {
  const anchor = await testAnchor();
  const hubCredential = newCredential('hub');
  const control = {
    post: 'pending' as PairingHub['post'],
    posted: [] as PairingRequest[],
    reads: ['pending'] as ReadAnswer[],
    seen: [] as PairingHub['seen'],
    servedAnchor: undefined as string | undefined,
  };
  const ownAnchor = options.signedBy ?? anchor;
  const anchorSha256 = sha256OfDer(new X509Certificate(ownAnchor.certificate).raw);
  // The answer to a read, when the code on screen makes the signature with the stand-in's anchor.
  const readAnswer = (signature: string): Response => {
    const next = control.reads.length > 1 ? control.reads.shift() : control.reads[0];
    switch (next) {
      case 'approve':
      case 'approve-wrong-proof': {
        const code = codeOnScreen();
        const request = control.posted.find((posted) => posted.signature === signature);
        if (code === undefined || request === undefined) {
          return Response.json({ code: noPairingRequestCode }, { status: 404 });
        }
        const expected = pairingSignature(code, {
          agentCredentialSha256: request.agent_credential_sha256,
          anchorSha256,
          cliCredentialSha256: request.cli_credential_sha256,
          node: request.node,
        });
        if (expected !== signature) {
          return Response.json({ code: noPairingRequestCode }, { status: 404 });
        }
        const hubCredentialSha256 = credentialHash(hubCredential);
        const proofCode = next === 'approve' ? code : newPairingCode();
        return Response.json({
          hub_credential_sha256: hubCredentialSha256,
          proof: approvalProof(proofCode, { hubCredentialSha256, signature }),
          state: 'approved',
        });
      }
      case 'not-held': {
        return Response.json({ code: noPairingRequestCode }, { status: 404 });
      }
      case 'version-unsupported': {
        return refusal426();
      }
      case 'refused':
      case 'expired': {
        return Response.json({ state: next });
      }
      default: {
        return Response.json({ expires_at: pendingUntil(), state: 'pending' });
      }
    }
  };
  const served = await serveStandInHub({
    anchor: ownAnchor,
    handle: async (request) => {
      const { pathname } = new URL(request.url);
      const body = await request.text();
      control.seen.push({ body, headers: request.headers, method: request.method, path: pathname });
      if (pathname === pairingAnchorPath) {
        return Response.json({ anchor: control.servedAnchor ?? anchor.certificate });
      }
      if (pathname === pairingRequestsPath && request.method === 'POST') {
        if (control.post === 'full') {
          return Response.json({ code: pairingRequestsFullCode }, { status: 429 });
        }
        if (control.post === 'version-unsupported') {
          return refusal426();
        }
        control.posted.push(pairingRequestSchema.parse(JSON.parse(body)));
        return Response.json({ expires_at: pendingUntil(), state: 'pending' }, { status: 201 });
      }
      if (pathname.startsWith(`${pairingRequestsPath}/`)) {
        return readAnswer(decodeURIComponent(pathname.slice(pairingRequestsPath.length + 1)));
      }
      return new Response(null, { status: 404 });
    },
  });
  hubs.push(served);
  const hub: PairingHub = Object.assign(control, {
    anchor: served.anchor,
    connections: served.connections,
    hubCredential,
    origin: served.origin,
    stop: served.stop,
  });
  return hub;
}

const run = async (
  hub: Pick<StandInHub, 'origin'>,
  extra: readonly string[] = [],
  fields: Partial<Pick<MockFields, 'env' | 'uid'>> = {},
) => {
  const mock = mockProcess({
    argv: ['pair', '--hub', hub.origin, '--node', 'node-a', '--state', state, ...extra],
    env: { HOME: home },
    platform: 'linux',
    uid,
    ...fields,
  });
  return { code: await agent.run({ process: mock }), mock };
};

const mode = (path: string): number => statSync(path).mode & 0o777;

// A pairing request file for `hub`, made `ageMs` ago, as an earlier `pair` left it.
async function keptFile(
  hub: Pick<StandInHub, 'origin' | 'anchor'>,
  { ageMs = 0, node = nodeA } = {},
): Promise<PairingRequestFile> {
  prepareStateFolder(state, uid, process.platform, () => {});
  const file: PairingRequestFile = {
    agentCredential: newCredential('agent'),
    cliCredential: newCredential('cli'),
    code: newPairingCode(),
    createdAt: new Date(Date.now() - ageMs).toISOString(),
    hubAnchor: hub.anchor,
    hubOrigin: hub.origin,
    node,
    signature: credentialHash(newCredential('agent')),
  };
  writePairingRequestFile(requestFile(), file, process.platform);
  return file;
}

test('pair sends a pairing request, shows the code, and on approval writes both credential files with the anchor', async () => {
  const hub = await pairingHub();
  hub.reads = ['pending', 'approve'];
  const { code, mock } = await run(hub);
  expect(code).toBe(0);
  expect(JSON.parse(mock.stdout.text)).toEqual({
    hub_origin: hub.origin,
    node: 'node-a',
    state: 'paired',
  });
  const store = readCredentials(agentStatePaths(state).credentials);
  const pairing = pairingOf(store);
  expect(pairing).toMatchObject({
    hubAnchor: hub.anchor,
    hubCredentialSha256: credentialHash(hub.hubCredential),
    hubOrigin: hub.origin,
    node: 'node-a',
  });
  const [posted] = hub.posted;
  expect(credentialHash(pairing?.agentCredential ?? '')).toBe(posted?.agent_credential_sha256);
  const cli = JSON.parse(readFileSync(cliFile, 'utf8')) as Record<string, string>;
  expect(cli).toMatchObject({ hub_anchor: hub.anchor, hub_origin: hub.origin, node: 'node-a' });
  expect(credentialHash(cli.credential ?? '')).toBe(posted?.cli_credential_sha256);
  expect(mode(cliFile)).toBe(0o600);
  expect(mode(agentStatePaths(state).credentials)).toBe(0o600);
  expect(existsSync(requestFile())).toBe(false);
  lockStateFolder(agentStatePaths(state)).release();
});

test('the anchor call carries the version header and no credential, and no call carries a credential or the code', async () => {
  const hub = await pairingHub();
  hub.reads = ['pending', 'approve'];
  const { mock } = await run(hub);
  const noteCode = /Pairing code for node-a: (\S+)\./u.exec(mock.stderr.text)?.[1] ?? '';
  expect(noteCode).not.toBe('');
  const [anchorCall] = hub.seen;
  expect(anchorCall?.path).toBe(pairingAnchorPath);
  expect(anchorCall?.headers.get(versionHeader)).toBe(`agent/${Package.version}`);
  expect(anchorCall?.headers.get(authorizationHeaderName)).toBeNull();
  const cli = JSON.parse(readFileSync(cliFile, 'utf8')) as { credential: string };
  const agentCredential = pairingOf(
    readCredentials(agentStatePaths(state).credentials),
  )?.agentCredential;
  const everything = hub.seen.map(
    (seen) => `${seen.path} ${JSON.stringify([...seen.headers.entries()])} ${seen.body}`,
  );
  for (const secret of [cli.credential, agentCredential ?? '', noteCode]) {
    expect(textsHolding(everything, secret)).toEqual([]);
  }
});

test('the code is shown once in the operator note with the approve command, and no credential is shown', async () => {
  const hub = await pairingHub();
  hub.reads = ['pending', 'approve'];
  const { mock } = await run(hub);
  const noteCode = /Pairing code for node-a: (\S+)\./u.exec(mock.stderr.text)?.[1] ?? '';
  const lines = mock.stderr.text.split('\n');
  const holding = textsHolding(lines, noteCode);
  expect(holding).toHaveLength(1);
  expect(holding[0]).toContain(`handspike-hub node approve node-a --code ${noteCode}`);
  expect(holding[0]).toContain('It lasts until');
  const cli = JSON.parse(readFileSync(cliFile, 'utf8')) as { credential: string };
  const agentCredential =
    pairingOf(readCredentials(agentStatePaths(state).credentials))?.agentCredential ?? '';
  for (const secret of [cli.credential, agentCredential]) {
    expect(textsHolding([mock.stderr.text, mock.stdout.text], secret)).toEqual([]);
  }
  // The code rests in no file once the pairing is finished, and each credential only in its file.
  expect(scanFolder(scratch, noteCode).holding).toEqual([]);
  expect(scanFolder(scratch, agentCredential).holding).toEqual(['state/credentials.json']);
  expect(scanFolder(scratch, cli.credential).holding).toEqual([
    'home/.local/state/handspike/credential.json',
  ]);
});

test('with --no-wait, pair exits pending with the code on standard output and keeps it in the pairing request file alone', async () => {
  const hub = await pairingHub();
  const { code, mock } = await run(hub, ['--no-wait']);
  expect(code).toBe(0);
  const result = JSON.parse(mock.stdout.text) as Record<string, string>;
  expect(result).toMatchObject({ hub_origin: hub.origin, node: 'node-a', state: 'pending' });
  expect(result.expires_at).toMatch(/^\d{4}-/u);
  const kept = readPairingRequestFile(requestFile(), process.platform);
  expect(result.code).toBe(kept?.code);
  expect(mode(requestFile())).toBe(0o600);
  expect(textsHolding([mock.stderr.text], kept?.code ?? '')).toEqual([]);
  expect(scanFolder(scratch, kept?.code ?? '').holding).toEqual(['state/pairing-request.json']);
  for (const secret of [kept?.agentCredential ?? '', kept?.cliCredential ?? '']) {
    expect(scanFolder(scratch, secret).holding).toEqual(['state/pairing-request.json']);
    expect(textsHolding([mock.stderr.text, mock.stdout.text], secret)).toEqual([]);
  }
  expect(existsSync(cliFile)).toBe(false);
  expect(pairingOf(readCredentials(agentStatePaths(state).credentials))).toBeUndefined();
});

test('a pair left pending is taken up again: a pending read shows the same code, and an approved one finishes', async () => {
  const hub = await pairingHub();
  await run(hub, ['--no-wait']);
  const first = readPairingRequestFile(requestFile(), process.platform);
  const again = await run(hub, ['--no-wait']);
  expect(JSON.parse(again.mock.stdout.text)).toMatchObject({ code: first?.code, state: 'pending' });
  expect(hub.posted).toHaveLength(1);
  hub.reads = ['approve'];
  const finished = await run(hub);
  expect(finished.code).toBe(0);
  expect(JSON.parse(finished.mock.stdout.text)).toMatchObject({ state: 'paired' });
  expect(hub.posted).toHaveLength(1);
  expect(pairingOf(readCredentials(agentStatePaths(state).credentials))?.agentCredential).toBe(
    first?.agentCredential,
  );
  expect(existsSync(requestFile())).toBe(false);
});

test('a pair interrupted after it wrote the credential store finishes when it runs again', async () => {
  const hub = await pairingHub();
  await run(hub, ['--no-wait']);
  const file = readPairingRequestFile(requestFile(), process.platform);
  // As though a finish stopped after it wrote the store: the file is still there.
  const paths = agentStatePaths(state);
  writeCredentials(
    paths.credentials,
    withPairing(
      {},
      {
        agentCredential: file?.agentCredential ?? '',
        hubAnchor: hub.anchor,
        hubCredentialSha256: credentialHash(hub.hubCredential),
        hubOrigin: hub.origin,
        node: nodeA,
      },
    ),
    process.platform,
  );
  hub.reads = ['approve'];
  const { code } = await run(hub);
  expect(code).toBe(0);
  expect(pairingOf(readCredentials(paths.credentials))?.agentCredential).toBe(
    file?.agentCredential,
  );
  expect(JSON.parse(readFileSync(cliFile, 'utf8'))).toMatchObject({
    credential: file?.cliCredential,
  });
  expect(existsSync(requestFile())).toBe(false);
  expect(hub.posted).toHaveLength(1);
});

test('a pairing request file for another origin or Node is removed and a new pairing request sent', async () => {
  const hub = await pairingHub();
  const other = await keptFile(hub, { node: nodeIdentitySchema.parse('node-b') });
  const { code, mock } = await run(hub, ['--no-wait']);
  expect(code).toBe(0);
  expect(hub.posted).toHaveLength(1);
  const kept = readPairingRequestFile(requestFile(), process.platform);
  expect(kept?.node).toBe('node-a');
  expect(kept?.code).not.toBe(other.code);
  expect(JSON.parse(mock.stdout.text)).toMatchObject({ code: kept?.code });
});

test('an approval with a proof the code does not make removes the file and writes no credential', async () => {
  const hub = await pairingHub();
  hub.reads = ['approve-wrong-proof'];
  const { code, mock } = await run(hub);
  expect(code).toBe(76);
  expect(mock.stderr.text).toContain('a proof the pairing code does not make');
  expect(existsSync(requestFile())).toBe(false);
  expect(existsSync(cliFile)).toBe(false);
  expect(readCredentials(agentStatePaths(state).credentials)).toEqual({});
});

test.each([
  ['refused', 'An operator refused the pairing request'],
  ['expired', 'The pairing request expired'],
  ['not-held', 'The Hub holds no such pairing request'],
] as const)(
  'a kept pairing request the Hub answers %s is removed, and pair says so without sending another',
  async (answer, sentence) => {
    const hub = await pairingHub();
    await keptFile(hub);
    hub.reads = [answer];
    const { code, mock } = await run(hub);
    expect(code).toBe(75);
    expect(mock.stderr.text).toContain(sentence);
    expect(mock.stderr.text).toContain('Run pair again');
    expect(existsSync(requestFile())).toBe(false);
    expect(hub.posted).toHaveLength(0);
  },
);

test('a kept pairing request the Hub answers pending shows its code again, and sends no new one', async () => {
  const hub = await pairingHub();
  const kept = await keptFile(hub);
  const { code, mock } = await run(hub, ['--no-wait']);
  expect(code).toBe(0);
  expect(JSON.parse(mock.stdout.text)).toMatchObject({ code: kept.code, state: 'pending' });
  expect(hub.posted).toHaveLength(0);
});

test('a Hub that cannot be reached keeps a pairing request file younger than 15 minutes, and says when it lapses', async () => {
  const hub = await pairingHub();
  const kept = await keptFile(hub, { ageMs: minute });
  await hub.stop();
  const { code, mock } = await run(hub);
  expect(code).toBe(69);
  expect(mock.stderr.text).toContain('could not be reached or verified');
  expect(mock.stderr.text).toContain(
    new Date(Date.parse(kept.createdAt) + 15 * minute).toISOString(),
  );
  expect(readPairingRequestFile(requestFile(), process.platform)).toEqual(kept);
});

test('a Hub that cannot be verified by the kept anchor has an older pairing request file replaced by a new one', async () => {
  const hub = await pairingHub();
  const stranger = await otherAnchor();
  const kept = await keptFile(
    { anchor: stranger.certificate, origin: hub.origin },
    { ageMs: 16 * minute },
  );
  const { code, mock } = await run(hub, ['--no-wait']);
  expect(code).toBe(0);
  expect(hub.posted).toHaveLength(1);
  const replaced = readPairingRequestFile(requestFile(), process.platform);
  expect(replaced?.hubAnchor).toBe(hub.anchor);
  expect(replaced?.code).not.toBe(kept.code);
  expect(JSON.parse(mock.stdout.text)).toMatchObject({ code: replaced?.code, state: 'pending' });
});

test('a stand-in whose certificate the anchor it served did not sign gets no pairing request', async () => {
  const hub = await pairingHub({ signedBy: await otherAnchor() });
  const { code, mock } = await run(hub);
  expect(code).toBe(69);
  expect(mock.stderr.text).toContain('could not be reached or verified');
  expect(hub.seen.map((seen) => seen.path)).toEqual([pairingAnchorPath]);
  expect(existsSync(cliFile)).toBe(false);
  expect(pairingOf(readCredentials(agentStatePaths(state).credentials))).toBeUndefined();
});

test('an anchor that is not a certificate authority is refused before anything is written', async () => {
  const hub = await pairingHub();
  // A serving certificate, which no caller may take as an anchor.
  hub.servedAnchor = (
    await issueServingCertificate({
      anchor: await testAnchor(),
      names: ['127.0.0.1'],
      run: runOpenssl,
      workFolder: scratch,
    })
  ).cert;
  const { code, mock } = await run(hub);
  expect(code).toBe(76);
  expect(mock.stderr.text).toContain("not a certificate authority's certificate");
  expect(existsSync(requestFile())).toBe(false);
  expect(hub.seen.map((seen) => seen.path)).toEqual([pairingAnchorPath]);
});

test('a Hub that answers 426 says the Agent version is outside its window', async () => {
  const hub = await pairingHub();
  hub.post = 'version-unsupported';
  const { code, mock } = await run(hub);
  expect(code).toBe(78);
  expect(mock.stderr.text).toContain("outside the Hub's version window");
  expect(mock.stderr.text).toContain('from 9.0.0 to 9.1.0');
  expect(mock.stderr.text).toContain('Install an Agent build inside that window');
  expect(existsSync(requestFile())).toBe(false);
});

test('a Hub holding too many pending pairing requests is reported, and the file removed', async () => {
  const hub = await pairingHub();
  hub.post = 'full';
  const { code, mock } = await run(hub);
  expect(code).toBe(75);
  expect(mock.stderr.text).toContain('as many pending pairing requests as it keeps');
  expect(existsSync(requestFile())).toBe(false);
});

test('pair stops waiting once the pairing request is 15 minutes old by the Agent clock, and keeps the file', async () => {
  const hub = await pairingHub();
  const kept = await keptFile(hub, { ageMs: 15 * minute - 500 });
  hub.reads = ['pending'];
  const { code, mock } = await run(hub);
  expect(code).toBe(75);
  expect(mock.stderr.text).toContain("within its 15 minutes by this machine's clock");
  expect(readPairingRequestFile(requestFile(), process.platform)).toEqual(kept);
});

test('pair refuses a plain http Hub origin and touches nothing', async () => {
  const { code, mock } = await run({ origin: 'http://hub.example.com:7420' });
  expect(code).toBe(2);
  expect(mock.stderr.text).toContain('The Hub serves only https');
  expect(existsSync(state)).toBe(false);
});

test('pair keeps every other key of the credential store and drops what the earlier pairing gave', async () => {
  const hub = await pairingHub();
  prepareStateFolder(state, uid, process.platform, () => {});
  const paths = agentStatePaths(state);
  writeFileSync(paths.credentials, JSON.stringify({ later_key: 'kept', node: 'node-old' }));
  writeFileSync(paths.captureScope, JSON.stringify({ files: [], workspaceRoot: '~/old' }));
  writeFileSync(paths.checkInInterval, JSON.stringify({ seconds: 60 }));
  const time = new Date().toISOString();
  const options = { now: time, paths, platform: process.platform, warn: () => {} };
  const previous = openKeptStore(options);
  previous.apply(
    'packages.updates:policy',
    {
      formula: 'packages.updates',
      formulaVersion: 1,
      kind: 'record',
      recorded: {
        aptElevation: 'user',
        intervalSeconds: 60,
        itemFormulaVersion: packageFormula.version,
        items: [
          { autoUpdate: true, manager: 'apt', name: 'tool', state: 'present', version: 'latest' },
        ],
      },
    },
    time,
  );
  previous.close();
  hub.reads = ['approve'];
  expect((await run(hub)).code).toBe(0);
  expect(readCredentials(paths.credentials)).toMatchObject({ later_key: 'kept', node: 'node-a' });
  expect(existsSync(paths.captureScope)).toBe(false);
  expect(existsSync(paths.checkInInterval)).toBe(false);
  const current = openKeptStore(options);
  try {
    expect(current.all()).toEqual([]);
  } finally {
    current.close();
  }
});

test('pair under XDG_STATE_HOME still writes the CLI credential file under the home', async () => {
  const hub = await pairingHub();
  hub.reads = ['approve'];
  const xdg = join(scratch, 'xdg');
  expect((await run(hub, [], { env: { HOME: home, XDG_STATE_HOME: xdg } })).code).toBe(0);
  expect(existsSync(cliFile)).toBe(true);
  expect(existsSync(join(xdg, 'handspike', 'credential.json'))).toBe(false);
});

test('pair refuses root and touches nothing', async () => {
  const hub = await pairingHub();
  const { code, mock } = await run(hub, [], { uid: 0 });
  expect(code).toBe(77);
  expect(mock.stderr.text).toContain('The Agent never runs as root.');
  expect(existsSync(state)).toBe(false);
  expect(hub.seen).toEqual([]);
});

test('pair fails at once while the Agent holds the state folder, and calls no Hub', async () => {
  const hub = await pairingHub();
  const lock = lockStateFolder(prepareStateFolder(state, uid, process.platform, () => {}));
  try {
    const { code, mock } = await run(hub);
    expect(code).toBe(75);
    expect(mock.stderr.text).toContain('Another Agent is already running');
  } finally {
    lock.release();
  }
  expect(hub.seen).toEqual([]);
  expect(existsSync(cliFile)).toBe(false);
});

test('stopping pair while it waits keeps the pairing request file, so a later pair takes it up', async () => {
  const hub = await pairingHub();
  const mock = mockProcess({
    argv: ['pair', '--hub', hub.origin, '--node', 'node-a', '--state', state],
    env: { HOME: home },
    platform: 'linux',
    uid,
  });
  const running = agent.run({ process: mock });
  await expect.poll(() => mock.stderr.text).toContain('Pairing code for node-a');
  mock.signals.raise('SIGINT');
  expect(await running).toBe(130);
  const kept = readPairingRequestFile(requestFile(), process.platform);
  expect(kept?.node).toBe('node-a');
  hub.reads = ['approve'];
  expect((await run(hub)).code).toBe(0);
  expect(hub.posted).toHaveLength(1);
});
