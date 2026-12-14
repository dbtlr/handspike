import { afterEach, expect, test, vi } from 'vite-plus/test';

import { connectAgent } from './agent-connection.js';

class Dial extends EventTarget {
  static attempts: Dial[] = [];
  constructor() {
    super();
    Dial.attempts.push(this);
  }
  terminate = vi.fn();
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  Dial.attempts = [];
});

function start() {
  vi.stubGlobal('WebSocket', Dial);
  vi.useFakeTimers();
  return connectAgent(
    { fetch: vi.fn(), origin: 'https://hub.example.com', tls: {} },
    'unused',
    '0.0.0',
  );
}

test('connection attempts time out and retry at capped exponential intervals until stopped', () => {
  const agent = start();
  for (const seconds of [1, 2, 4, 8, 16, 30, 30]) {
    const attempt = Dial.attempts.at(-1);
    const count = Dial.attempts.length;
    vi.advanceTimersByTime(10000);
    expect(attempt?.terminate).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(seconds * 1000 - 1);
    expect(Dial.attempts).toHaveLength(count);
    vi.advanceTimersByTime(1);
    expect(Dial.attempts).toHaveLength(count + 1);
  }
  Dial.attempts.at(-1)?.dispatchEvent(new Event('close'));
  agent.stop();
  expect(vi.getTimerCount()).toBe(0);
});

test('a heartbeat resets the retry delay and silence ends the link within 45 seconds', () => {
  const agent = start();
  Dial.attempts[0]?.dispatchEvent(new Event('close'));
  vi.advanceTimersByTime(1000);
  const online = Dial.attempts[1];
  online?.dispatchEvent(new Event('open'));
  vi.advanceTimersByTime(15000);
  online?.dispatchEvent(new Event('ping'));
  vi.advanceTimersByTime(44999);
  expect(online?.terminate).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1001);
  expect(online?.terminate).toHaveBeenCalledOnce();
  expect(Dial.attempts).toHaveLength(3);
  agent.stop();
  expect(vi.getTimerCount()).toBe(0);
});
