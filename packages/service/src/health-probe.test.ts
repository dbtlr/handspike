import { runOpenssl } from '@handspike/testing/openssl.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, test, vi } from 'vite-plus/test';

import { probeHealth } from './health-probe.js';
import { issueServingCertificate, makeTrustAnchor } from './hub-identity.js';
import type { TrustAnchor } from './hub-identity.js';

const answerFrom = async (
  body: unknown,
  program: 'hub' | 'agent',
  status = 200,
): Promise<string | undefined> => {
  const server = Bun.serve({
    fetch: () => Response.json(body, { status }),
    hostname: '127.0.0.1',
    port: 0,
  });
  try {
    const [row] = await probeHealth({
      listen: `127.0.0.1:${server.port}`,
      program,
      signal: new AbortController().signal,
    });
    expect(row?.name).toBe('health');
    return row?.value;
  } finally {
    await server.stop();
  }
};

test('a ready program is an ok row naming the program and its version', async () => {
  expect(await answerFrom({ program: 'hub', status: 'ok', version: '0.5.2' }, 'hub')).toBe(
    'ok, hub 0.5.2',
  );
  expect(await answerFrom({ program: 'agent', status: 'ok', version: '0.5.2' }, 'agent')).toBe(
    'ok, agent 0.5.2',
  );
});

test('an unavailable program is reported with its cause', async () => {
  expect(
    await answerFrom(
      { cause: 'The database is behind.', program: 'hub', status: 'unavailable', version: '0.5.2' },
      'hub',
      503,
    ),
  ).toBe('unavailable, hub 0.5.2: The database is behind.');
});

test('control characters in the version and the cause are escaped, so no answer adds a line', async () => {
  expect(
    await answerFrom(
      { cause: 'Bad.\r\n  health   ok', program: 'agent', status: 'unavailable', version: '1\n2' },
      'agent',
      503,
    ),
  ).toBe(String.raw`unavailable, agent 1\u000a2: Bad.\u000d\u000a  health   ok`);
  expect(await answerFrom({ program: 'agent', status: 'ok', version: '1\r2' }, 'agent')).toBe(
    String.raw`ok, agent 1\u000d2`,
  );
});

test('another program at the address is named, not taken for the expected one', async () => {
  expect(await answerFrom({ program: 'agent', status: 'ok', version: '0.5.2' }, 'hub')).toBe(
    'not the Hub: an agent answered at that address',
  );
  expect(await answerFrom({ program: 'hub', status: 'ok', version: '0.5.2' }, 'agent')).toBe(
    'not the Agent: a hub answered at that address',
  );
});

test('an address nothing answers at gives the reason', async () => {
  const server = Bun.serve({ fetch: () => new Response(), hostname: '127.0.0.1', port: 0 });
  const port = server.port;
  await server.stop(true);
  const [row] = await probeHealth({
    listen: `127.0.0.1:${port}`,
    program: 'hub',
    signal: new AbortController().signal,
  });
  expect(row?.value).toMatch(/^no answer: /);
});

test('a wildcard address is asked at its loopback, and a bad address is no answer', async () => {
  const server = Bun.serve({
    fetch: () => Response.json({ program: 'hub', status: 'ok', version: '1.0.0' }),
    hostname: '127.0.0.1',
    port: 0,
  });
  try {
    const [row] = await probeHealth({
      listen: `0.0.0.0:${server.port}`,
      program: 'hub',
      signal: new AbortController().signal,
    });
    expect(row?.value).toBe('ok, hub 1.0.0');
  } finally {
    await server.stop();
  }
  const [bad] = await probeHealth({
    listen: 'nonsense',
    program: 'hub',
    signal: new AbortController().signal,
  });
  expect(bad?.value).toMatch(/^no answer: .*not host:port/);
});

test('a program that does not answer within 3 seconds is no answer', async () => {
  const server = Bun.serve({
    fetch: async () => Promise.withResolvers<Response>().promise,
    hostname: '127.0.0.1',
    port: 0,
  });
  try {
    const started = Date.now();
    const [row] = await probeHealth({
      listen: `127.0.0.1:${server.port}`,
      program: 'hub',
      signal: new AbortController().signal,
    });
    expect(row?.value).toMatch(/^no answer: /);
    expect(Date.now() - started).toBeGreaterThanOrEqual(2900);
  } finally {
    await server.stop(true);
  }
}, 10_000);

test('each wildcard address is asked at its own loopback', async () => {
  const asked = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('refused'));
  try {
    await Promise.all(
      ['0.0.0.0:7421', '[::]:7421'].map(async (listen) =>
        probeHealth({ listen, program: 'agent', signal: new AbortController().signal }),
      ),
    );
    expect(
      asked.mock.calls.map(([url]) => (typeof url === 'string' ? url : 'not a string')),
    ).toEqual(['http://127.0.0.1:7421/api/v1/health', 'http://[::1]:7421/api/v1/health']);
  } finally {
    asked.mockRestore();
  }
});

test('an answer longer than 64 KiB is no answer, read no further', async () => {
  const server = Bun.serve({
    fetch: () =>
      new Response(
        new ReadableStream({
          pull(controller) {
            // An endless body: the probe must stop reading it.
            controller.enqueue(new Uint8Array(65_536).fill(32));
          },
        }),
        { headers: { 'content-type': 'application/json' } },
      ),
    hostname: '127.0.0.1',
    port: 0,
  });
  try {
    const [row] = await probeHealth({
      listen: `127.0.0.1:${server.port}`,
      program: 'agent',
      signal: new AbortController().signal,
    });
    expect(row?.value).toMatch(/^no answer: .*64 KiB/u);
  } finally {
    await server.stop(true);
  }
});

// A Hub serves only TLS under its trust anchor (ADR-0053), so its probe verifies it by that anchor.

async function tlsAnswer(
  anchor: TrustAnchor,
  names: readonly string[],
  probeWith: { anchor: string; name: string },
): Promise<string | undefined> {
  const serving = await issueServingCertificate({
    anchor,
    names,
    run: runOpenssl,
    workFolder: makeScratchDirectory('health-probe'),
  });
  const server = Bun.serve({
    fetch: () => Response.json({ program: 'hub', status: 'ok', version: '0.5.2' }),
    hostname: '127.0.0.1',
    port: 0,
    tls: { cert: serving.cert, key: serving.key },
  });
  try {
    const [row] = await probeHealth({
      listen: `127.0.0.1:${server.port}`,
      program: 'hub',
      signal: new AbortController().signal,
      tls: probeWith,
    });
    return row?.value;
  } finally {
    await server.stop(true);
  }
}

test('a Hub serving a certificate its anchor signed for the serving name answers over TLS', async () => {
  const anchor = await makeTrustAnchor(runOpenssl);
  expect(
    await tlsAnswer(anchor, ['127.0.0.1'], { anchor: anchor.certificate, name: '127.0.0.1' }),
  ).toBe('ok, hub 0.5.2');
  // Reached at the loopback, verified as the name its certificate carries.
  expect(
    await tlsAnswer(anchor, ['hub.example.com'], {
      anchor: anchor.certificate,
      name: 'hub.example.com',
    }),
  ).toBe('ok, hub 0.5.2');
});

test('a Hub whose certificate another anchor signed, or that names another host, is no answer', async () => {
  const anchor = await makeTrustAnchor(runOpenssl);
  const other = await makeTrustAnchor(runOpenssl);
  expect(
    await tlsAnswer(other, ['127.0.0.1'], { anchor: anchor.certificate, name: '127.0.0.1' }),
  ).toMatch(/^no answer: /u);
  expect(
    await tlsAnswer(anchor, ['hub.example.com'], {
      anchor: anchor.certificate,
      name: '127.0.0.1',
    }),
  ).toMatch(/^no answer: /u);
});

test('with an anchor the probe never asks over plain HTTP', async () => {
  const anchor = await makeTrustAnchor(runOpenssl);
  const asked: string[] = [];
  const server = Bun.serve({
    fetch: (request) => {
      asked.push(request.url);
      return Response.json({ program: 'hub', status: 'ok', version: '0.5.2' });
    },
    hostname: '127.0.0.1',
    port: 0,
  });
  try {
    const [row] = await probeHealth({
      listen: `127.0.0.1:${server.port}`,
      program: 'hub',
      signal: new AbortController().signal,
      tls: { anchor: anchor.certificate, name: '127.0.0.1' },
    });
    expect(row?.value).toMatch(/^no answer: /u);
    expect(asked).toEqual([]);
  } finally {
    await server.stop(true);
  }
});

test('a Hub that listens on port 443 is asked there, though its origin names no port', async () => {
  const anchor = await makeTrustAnchor(runOpenssl);
  const [row] = await probeHealth({
    listen: '127.0.0.1:443',
    program: 'hub',
    signal: new AbortController().signal,
    tls: { anchor: anchor.certificate, name: '127.0.0.1' },
  });
  // Nothing of this Hub answers there, so the probe says why the connection failed. Before, it
  // refused its own origin, `https://127.0.0.1:443`, and never asked.
  expect(row?.value).toMatch(/^no answer: /u);
  expect(row?.value).not.toContain('HTTPS origin');
});
