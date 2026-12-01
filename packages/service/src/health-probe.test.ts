import { expect, test } from 'vite-plus/test';

import { probeHealth } from './health-probe.js';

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
