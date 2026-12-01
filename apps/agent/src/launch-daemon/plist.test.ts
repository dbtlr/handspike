import { expect, test } from 'vite-plus/test';

import {
  daemonLogPath,
  daemonPath,
  daemonPlist,
  daemonTemporaryPrefix,
  readPlist,
  UnitValueControlError,
} from './plist.js';
import type { DaemonValues } from './plist.js';

const values: DaemonValues = {
  account: 'user',
  environment: [
    ['USER', 'user'],
    ['HANDSPIKE_AGENT_STATE', '/Users/user/.local/state/handspike-agent'],
    ['HOME', '/Users/user'],
    ['LOGNAME', 'user'],
    ['HANDSPIKE_AGENT_LISTEN', '127.0.0.1:7421'],
  ],
  home: '/Users/user',
  label: 'dev.handspike.agent',
  words: ['/usr/local/bin/handspike-agent', 'serve'],
};

test('the job’s file, its temporary files, and its log sit outside every home', () => {
  expect(daemonPath('dev.handspike.agent')).toBe(
    '/Library/LaunchDaemons/dev.handspike.agent.plist',
  );
  expect(daemonTemporaryPrefix('dev.handspike.agent')).toBe('dev.handspike.agent.plist.tmp-');
  expect(daemonTemporaryPrefix('dev.handspike.agent').endsWith('.plist')).toBe(false);
  expect(daemonLogPath('user')).toBe('/Library/Logs/handspike-agent/user.log');
});

test('the property list runs the account’s Agent at boot with its groups, umask, and a root-owned log', () => {
  expect(daemonPlist(values)).toBe(`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>dev.handspike.agent</string>
  <key>ProgramArguments</key>
  <array>
    <string>/usr/local/bin/handspike-agent</string>
    <string>serve</string>
  </array>
  <key>WorkingDirectory</key>
  <string>/Users/user</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>10</integer>
  <key>EnvironmentVariables</key>
  <dict>
    <key>HANDSPIKE_AGENT_LISTEN</key>
    <string>127.0.0.1:7421</string>
    <key>HANDSPIKE_AGENT_STATE</key>
    <string>/Users/user/.local/state/handspike-agent</string>
    <key>HOME</key>
    <string>/Users/user</string>
    <key>LOGNAME</key>
    <string>user</string>
    <key>USER</key>
    <string>user</string>
  </dict>
  <key>UserName</key>
  <string>user</string>
  <key>InitGroups</key>
  <true/>
  <key>StandardOutPath</key>
  <string>/Library/Logs/handspike-agent/user.log</string>
  <key>StandardErrorPath</key>
  <string>/Library/Logs/handspike-agent/user.log</string>
  <key>Umask</key>
  <integer>63</integer>
</dict>
</plist>
`);
});

test('every string is escaped for XML', () => {
  const text = daemonPlist({
    ...values,
    environment: [['HANDSPIKE_AGENT_STATE', `/Users/a&b/<"it's">`]],
    words: ['/opt/a&b/handspike-agent', 'serve'],
  });
  expect(text).toContain('<string>/opt/a&amp;b/handspike-agent</string>');
  expect(text).toContain('<string>/Users/a&amp;b/&lt;&quot;it&apos;s&quot;&gt;</string>');
});

test('a value holding a control character is refused', () => {
  for (const changed of [
    { ...values, home: '/Users/user\n' },
    { ...values, words: ['/bin/agent\u0000', 'serve'] as const },
    { ...values, environment: [['HANDSPIKE_AGENT_STATE', '/tmp/a\tb']] as const },
    { ...values, environment: [['BAD\rNAME', 'x']] as const },
    { ...values, account: 'us\u007Fer' },
    { ...values, label: 'dev.handspike.agent\u0085' },
  ]) {
    expect(() => daemonPlist(changed)).toThrow(/control character/u);
  }
});

test('a value holding a character XML 1.0 cannot represent is refused', () => {
  for (const changed of [
    { ...values, home: '/Users/user\uFFFF' },
    { ...values, words: ['/bin/agent\uFFFE', 'serve'] as const },
    { ...values, environment: [['HANDSPIKE_AGENT_STATE', '/tmp/a\uD800b']] as const },
    { ...values, account: 'us\uDC00er' },
  ]) {
    expect(() => daemonPlist(changed)).toThrow(UnitValueControlError);
  }
});

test('a value holding a character outside the Basic Multilingual Plane is written', () => {
  expect(daemonPlist({ ...values, home: '/Users/\u{1F600}' })).toContain(
    '<string>/Users/\u{1F600}</string>',
  );
});

test('an environment name given twice is refused', () => {
  expect(() =>
    daemonPlist({
      ...values,
      environment: [
        ['HOME', '/Users/user'],
        ['HOME', '/var/root'],
      ],
    }),
  ).toThrow(/HOME/u);
});

test('the property list reads back as written', () => {
  const read = readPlist(daemonPlist(values));
  expect(read).toBeInstanceOf(Map);
  const top = read instanceof Map ? read : new Map();
  expect(top.get('UserName')).toBe('user');
  expect(top.get('ProgramArguments')).toEqual(['/usr/local/bin/handspike-agent', 'serve']);
  expect(top.get('Umask')).toBe(63);
  expect(top.get('KeepAlive')).toBe(true);
  const environment = top.get('EnvironmentVariables');
  expect(environment instanceof Map && environment.get('HOME')).toBe('/Users/user');
});

test('reading decodes every entity and an empty string, and skips comments', () => {
  const read = readPlist(`<?xml version="1.0" encoding="UTF-8"?>
<!-- a comment -->
<plist version="1.0"><dict><key>a&amp;b</key><string>&lt;&#65;&#x42;&quot;&apos;&gt;</string>
<key>empty</key><string/><key>none</key><false/><key>list</key><array/></dict></plist>`);
  expect(read).toEqual(
    new Map<string, unknown>([
      ['a&b', `<AB"'>`],
      ['empty', ''],
      ['none', false],
      ['list', []],
    ]),
  );
});

test('text that is not a property list reads as nothing', () => {
  for (const text of [
    '',
    'not xml',
    '<plist version="1.0"><dict><key>a</key></dict></plist>',
    '<plist version="1.0"><dict><key>a</key><string>x</string><key>a</key><string>y</string></dict></plist>',
    '<plist version="1.0"><dict><key>a</key><string>&bogus;</string></dict></plist>',
    '<plist version="1.0"><dict><key>a</key><string>&#x110000;</string></dict></plist>',
    '<plist version="1.0"><dict><key>a</key><string>&#1114112;</string></dict></plist>',
    '<plist version="1.0"><dict><key>a</key><integer>ten</integer></dict></plist>',
    '<plist version="1.0"><dict><key>a</key><string>x</string></dict>',
    '<plist version="1.0"><dict></dict></plist><plist/>',
  ]) {
    expect(readPlist(text)).toBeUndefined();
  }
});
