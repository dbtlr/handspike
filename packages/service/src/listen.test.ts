import { expect, test } from 'vite-plus/test';

import { InvalidListenError, isLoopbackHost, parseListen } from './listen.js';

test('parseListen reads host:port and bracketed IPv6', () => {
  expect(parseListen('127.0.0.1:7420')).toEqual({ hostname: '127.0.0.1', port: 7420 });
  expect(parseListen('[::1]:80')).toEqual({ hostname: '::1', port: 80 });
  expect(parseListen('localhost:0')).toEqual({ hostname: 'localhost', port: 0 });
  for (const bad of ['7420', 'host', 'host:', ':80', 'host:65536', 'host:port', '::1:80']) {
    expect(() => parseListen(bad), bad).toThrow(InvalidListenError);
  }
});

test('isLoopbackHost takes 127.0.0.0/8, ::1 and localhost, and nothing else', () => {
  for (const host of [
    '127.0.0.1',
    '127.0.0.2',
    '127.255.255.254',
    '::1',
    '0:0:0:0:0:0:0:1',
    'localhost',
  ]) {
    expect(isLoopbackHost(host), host).toBe(true);
  }
  for (const host of [
    '0.0.0.0',
    '192.0.2.10',
    '128.0.0.1',
    '127.0.0.256',
    '127.1',
    '::',
    '2001:db8::1',
    '::ffff:127.0.0.1',
    'node-a.example.com',
    'localhost.example.com',
    '',
  ]) {
    expect(isLoopbackHost(host), host).toBe(false);
  }
});
