/// <reference types="bun" />
import { expect, test } from 'bun:test';

import { caskOwner } from './apps.js';

const owner = caskOwner([
  { full_token: 'ghostty', artifacts: [{ app: ['Ghostty.app'] }] },
  {
    full_token: 'tailscale-app',
    artifacts: [
      { uninstall: [{ quit: 'io.tailscale.ipn.macsys', pkgutil: 'com.tailscale.ipn.macsys' }] },
      { pkg: ['T.pkg'] },
    ],
  },
  {
    full_token: 'zoom',
    artifacts: [
      { uninstall: [{ signal: ['KILL', 'us.zoom.xos'], delete: ['/Applications/zoom.us.app'] }] },
      { pkg: ['Z.pkg'] },
    ],
  },
  {
    full_token: 'other-pkg',
    artifacts: [
      { uninstall: [{ quit: 'com.other' }] },
      { pkg: ['O.pkg'] },
      { zap: [{ trash: ['~/Library/Hermes'] }] },
    ],
  },
]);

test('an app cask owns the .app it copies, whatever its bundle id', () => {
  expect(owner('Ghostty.app', 'com.mitchellh.ghostty')).toBe('ghostty');
});

test('a pkg cask owns the app its uninstall steps name, by bundle id or by /Applications path', () => {
  expect(owner('Tailscale.app', 'io.tailscale.ipn.macsys')).toBe('tailscale-app');
  expect(owner('zoom.us.app', 'us.zoom.xos')).toBe('zoom');
  expect(owner('zoom.us.app', null)).toBe('zoom');
});

test('an app no cask names, even in its zap steps, has no owner', () => {
  expect(owner('Hermes.app', 'com.nousresearch.hermes')).toBeUndefined();
  expect(owner('Tailscale.app', 'io.tailscale.ipn.macos')).toBeUndefined();
});
