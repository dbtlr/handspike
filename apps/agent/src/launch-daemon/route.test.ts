import { describe, expect, test } from 'vite-plus/test';

import { routeServiceChild, serviceChildren } from './route.js';
import type { Route, RouteFacts, ServiceChild } from './route.js';

// A fact the row states, or both values when the row leaves it as `any`.
const values = (fixed: boolean | undefined): readonly boolean[] =>
  fixed === undefined ? [true, false] : [fixed];

// Every combination of the facts a row leaves as `any`, so a row is checked whole.
function cases(
  children: readonly ServiceChild[],
  fixed: Partial<Omit<RouteFacts, 'child' | 'platform'>>,
): RouteFacts[] {
  return children.flatMap((child) =>
    values(fixed.root).flatMap((root) =>
      values(fixed.daemonInstalled).flatMap((daemonInstalled) =>
        values(fixed.guiAgentInstalled).map((guiAgentInstalled) => ({
          child,
          daemonInstalled,
          guiAgentInstalled,
          platform: 'darwin',
          root,
        })),
      ),
    ),
  );
}

const others: readonly ServiceChild[] = ['uninstall', 'start', 'stop', 'restart'];

describe('on macOS, each row of the route table', () => {
  const rows: [string, RouteFacts[], Route][] = [
    ['status with the daemon installed', cases(['status'], { daemonInstalled: true }), 'daemon'],
    [
      'status as root without the daemon',
      cases(['status'], { daemonInstalled: false, root: true }),
      'root-without-daemon',
    ],
    [
      'status not as root without the daemon',
      cases(['status'], { daemonInstalled: false, root: false }),
      'loom',
    ],
    ['install as root', cases(['install'], { root: true }), 'daemon'],
    [
      'install not as root with the daemon installed',
      cases(['install'], { daemonInstalled: true, root: false }),
      'needs-root',
    ],
    [
      'install not as root without the daemon',
      cases(['install'], { daemonInstalled: false, root: false }),
      'loom-fallback',
    ],
    [
      'uninstall not as root with the login-session agent installed',
      cases(['uninstall'], { guiAgentInstalled: true, root: false }),
      'loom',
    ],
    [
      'another child as root with the daemon installed',
      cases(others, { daemonInstalled: true, root: true }),
      'daemon',
    ],
    [
      'another child not as root with the daemon installed',
      cases(others, { daemonInstalled: true, root: false }).filter(
        (facts) => facts.child !== 'uninstall' || !facts.guiAgentInstalled,
      ),
      'needs-root',
    ],
    [
      'another child as root without the daemon',
      cases(others, { daemonInstalled: false, root: true }),
      'root-without-daemon',
    ],
    [
      'another child not as root without the daemon',
      cases(others, { daemonInstalled: false, root: false }),
      'loom',
    ],
  ];

  test.each(rows)('%s', (_name, facts, route) => {
    for (const each of facts) {
      expect({ facts: each, route: routeServiceChild(each) }).toEqual({ facts: each, route });
    }
  });
});

test('a non-root uninstall removes the login-session agent even when the daemon is installed', () => {
  expect(
    routeServiceChild({
      child: 'uninstall',
      daemonInstalled: true,
      guiAgentInstalled: true,
      platform: 'darwin',
      root: false,
    }),
  ).toBe('loom');
});

test('on every platform but macOS each child is Loom’s', () => {
  for (const platform of ['linux', 'win32', 'freebsd']) {
    for (const facts of cases(serviceChildren, {})) {
      expect(routeServiceChild({ ...facts, platform })).toBe('loom');
    }
  }
});
