import { expect, test } from 'vite-plus/test';

import { InvalidListenError, parseListen } from './listen.js';

test('parseListen reads host:port and bracketed IPv6', () => {
  expect(parseListen('127.0.0.1:7420')).toEqual({ hostname: '127.0.0.1', port: 7420 });
  expect(parseListen('[::1]:80')).toEqual({ hostname: '::1', port: 80 });
  expect(parseListen('localhost:0')).toEqual({ hostname: 'localhost', port: 0 });
  for (const bad of ['7420', 'host', 'host:', ':80', 'host:65536', 'host:port', '::1:80']) {
    expect(() => parseListen(bad), bad).toThrow(InvalidListenError);
  }
});
