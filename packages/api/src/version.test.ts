import { describe, expect, test } from 'vite-plus/test';

import {
  agentPolicy,
  decideVersion,
  formatParty,
  hubPolicy,
  hubWindow,
  isAccepted,
  parseParty,
  versionUnsupportedSchema,
} from './version.js';
import type { AcceptedRange, VersionPolicy } from './version.js';

const accepts = (hub: string, caller: string): boolean => isAccepted(hubWindow(hub), caller);

describe('the Hub window (ADR-0040)', () => {
  test('a Hub at 0.5.2 accepts 0.3.0 up to 0.5.2', () => {
    expect(hubWindow('0.5.2')).toEqual({ from: '0.3.0', to: '0.5.2' });
    for (const caller of ['0.3.0', '0.3.9', '0.4.0', '0.5.0', '0.5.1', '0.5.2']) {
      expect(accepts('0.5.2', caller), caller).toBe(true);
    }
  });

  test('a Hub at 0.5.2 refuses anything newer, older, or a prerelease of the floor', () => {
    for (const caller of ['0.5.3', '0.6.0', '1.0.0', '0.2.9', '0.3.0-rc.1', '0.5.3-rc.1']) {
      expect(accepts('0.5.2', caller), caller).toBe(false);
    }
  });

  test('a Hub at 0.1.0 counts from 0.0.0', () => {
    expect(hubWindow('0.1.0')).toEqual({ from: '0.0.0', to: '0.1.0' });
    expect(accepts('0.1.0', '0.0.5')).toBe(true);
    expect(accepts('0.1.0', '0.1.1')).toBe(false);
  });

  test('a Hub at 1.0.0-rc.2 accepts from its own version, not from 1.0.0', () => {
    expect(hubWindow('1.0.0-rc.2')).toEqual({ from: '1.0.0-rc.2', to: '1.0.0-rc.2' });
    expect(accepts('1.0.0-rc.2', '1.0.0-rc.2')).toBe(true);
    expect(accepts('1.0.0-rc.2', '1.0.0-rc.1')).toBe(false);
    expect(accepts('1.0.0-rc.2', '1.0.0')).toBe(false);
  });

  test('a caller at exactly the Hub prerelease version is accepted', () => {
    expect(accepts('0.5.2-next.3', '0.5.2-next.3')).toBe(true);
    expect(accepts('0.5.2-next.3', '0.5.2-next.4')).toBe(false);
    expect(accepts('0.5.2-next.3', '0.3.0')).toBe(true);
  });

  test('another major is refused', () => {
    expect(accepts('1.2.0', '0.9.0')).toBe(false);
    expect(accepts('1.2.0', '1.0.0')).toBe(true);
    expect(accepts('1.1.0', '1.0.0')).toBe(true);
  });

  test('isAccepted refuses text that is not a version', () => {
    const range: AcceptedRange = { from: '0.0.0', to: '9.9.9' };
    expect(isAccepted(range, 'banana')).toBe(false);
    expect(isAccepted(range, '')).toBe(false);
    expect(isAccepted(range, '1.0.0+build')).toBe(false);
  });

  test('hubWindow throws for a version that is not one', () => {
    expect(() => hubWindow('banana')).toThrow();
  });
});

describe('the header grammar', () => {
  test('parses a program and a version', () => {
    expect(parseParty('cli/0.6.0')).toEqual({ program: 'cli', version: '0.6.0' });
    expect(parseParty('agent/0.6.0-next.1')).toEqual({ program: 'agent', version: '0.6.0-next.1' });
    expect(parseParty('hub/10.20.30')).toEqual({ program: 'hub', version: '10.20.30' });
  });

  test.each([
    '',
    ' ',
    'cli',
    'cli/',
    '/0.6.0',
    'CLI/0.6.0',
    'Cli/0.6.0',
    ' cli/0.6.0',
    'cli/0.6.0 ',
    'cli /0.6.0',
    'cli/ 0.6.0',
    'cli/0.6.0+build.5',
    'cli/0.6',
    'cli/v0.6.0',
    'cli/01.6.0',
    'cli/0.6.0-',
    'cli/0.6.0-01',
    'cli/0.6.0/extra',
    'cli/0.6.0\n',
    'server/0.6.0',
    'cli/0.6.0, agent/0.6.0',
  ])('refuses %j', (value) => {
    expect(parseParty(value)).toBeUndefined();
  });

  test('formatParty writes what parseParty reads', () => {
    const party = { program: 'agent', version: '0.6.0-next.1' } as const;
    expect(formatParty(party)).toBe('agent/0.6.0-next.1');
    expect(parseParty(formatParty(party))).toEqual(party);
  });

  test('formatParty throws on what parseParty refuses', () => {
    expect(() => formatParty({ program: 'cli', version: '0.6.0+build' })).toThrow();
    expect(() => formatParty({ program: 'cli', version: '' })).toThrow();
    expect(() => formatParty({ program: 'cli', version: ' 0.6.0' })).toThrow();
    expect(() => formatParty({ program: 'server' as 'cli', version: '0.6.0' })).toThrow();
  });
});

describe('the refusal body', () => {
  test('reads a body without sender as null', () => {
    const body = versionUnsupportedSchema.parse({
      accepted: { from: '0.3.0', to: '0.5.2' },
      code: 'version_unsupported',
      receiver: 'hub/0.5.2',
      remedy: 'Send the header.',
    });
    expect(body.sender).toBeNull();
  });

  test('ignores a field it does not know', () => {
    const body = versionUnsupportedSchema.parse({
      accepted: { from: '*', to: '*' },
      code: 'version_unsupported',
      later: 1,
      receiver: 'hub/0.5.2',
      remedy: 'x',
      sender: 'cli/0.6.0',
    });
    expect(body).not.toHaveProperty('later');
    expect(body.sender).toBe('cli/0.6.0');
  });
});

describe('deciding one request', () => {
  const policy = hubPolicy('0.5.2');
  const restartNote = 'started before its binary was replaced';

  const refusal = (header: string | undefined, against: VersionPolicy = policy) => {
    const decision = decideVersion(header, against);
    if (decision.accepted) {
      throw new Error(`expected a refusal of ${String(header)}`);
    }
    return decision.answer;
  };

  test('hubPolicy serves the CLI and the Agent inside the Hub window', () => {
    expect(policy).toEqual({
      accepted: { from: '0.3.0', to: '0.5.2' },
      callers: ['cli', 'agent'],
      receiver: { program: 'hub', version: '0.5.2' },
    });
  });

  test('accepts a caller inside the window and names the sender', () => {
    expect(decideVersion('cli/0.5.0', policy)).toEqual({
      accepted: true,
      sender: { program: 'cli', version: '0.5.0' },
    });
    expect(decideVersion('agent/0.5.2', policy).accepted).toBe(true);
  });

  test('a missing header is refused with a null sender and the range', () => {
    const answer = refusal(undefined);
    expect(answer).toEqual({
      accepted: { from: '0.3.0', to: '0.5.2' },
      code: 'version_unsupported',
      receiver: 'hub/0.5.2',
      remedy: expect.stringContaining('<program>/<version>'),
      sender: null,
    });
    expect(answer.remedy).not.toContain(restartNote);
  });

  test('a malformed header is refused with the sender as it was sent', () => {
    const answer = refusal('cli/0.6');
    expect(answer.sender).toBe('cli/0.6');
    expect(answer.remedy).toContain('<program>/<version>');
    expect(refusal('').sender).toBe('');
  });

  test('a program the receiver does not serve is named in the remedy', () => {
    const answer = refusal('hub/0.5.2');
    expect(answer.sender).toBe('hub/0.5.2');
    expect(answer.remedy).toContain('cli');
    expect(answer.remedy).toContain('agent');
  });

  test('a CLI older than the range is told to bring it to the Hub version, with the restart note', () => {
    const answer = refusal('cli/0.2.9');
    expect(answer.accepted).toEqual({ from: '0.3.0', to: '0.5.2' });
    expect(answer.remedy).toContain('0.5.2');
    expect(answer.remedy).toContain(restartNote);
    expect(answer.remedy).not.toContain('Update the hub');
  });

  test('a CLI newer than the range is given both ways out, with the restart note', () => {
    const answer = refusal('cli/0.6.0');
    expect(answer.remedy).toContain('Update the hub');
    expect(answer.remedy).toContain('0.5.2');
    expect(answer.remedy).toContain(restartNote);
  });

  test('an Agent is refused without the restart note', () => {
    expect(refusal('agent/0.2.9').remedy).not.toContain(restartNote);
    expect(refusal('agent/0.6.0').remedy).not.toContain(restartNote);
    expect(refusal('agent/0.6.0').remedy).toContain('Update the hub');
  });

  test('a Hub or an Agent the policy does not serve is refused without the restart note', () => {
    const cliOnly: VersionPolicy = { ...policy, callers: ['cli'] };
    expect(refusal('hub/0.5.2').remedy).not.toContain(restartNote);
    expect(refusal('agent/0.5.2', cliOnly).remedy).not.toContain(restartNote);
  });

  test('a CLI the policy does not serve is refused with the restart note too', () => {
    const agentsOnly: VersionPolicy = { ...policy, callers: ['agent'] };
    expect(refusal('cli/0.5.2', agentsOnly).remedy).toContain(restartNote);
  });

  test('every remedy is one sentence', () => {
    for (const header of [undefined, 'x', 'hub/0.5.2', 'cli/0.2.9', 'cli/0.6.0', 'agent/0.6.0']) {
      const { remedy } = refusal(header);
      expect(remedy.endsWith('.')).toBe(true);
      expect(remedy.slice(0, -1)).not.toMatch(/\.\s/);
    }
  });

  describe('a policy that accepts any version', () => {
    const any: VersionPolicy = {
      accepted: 'any',
      callers: ['hub'],
      receiver: { program: 'agent', version: '0.5.2' },
    };

    test('accepts every version of a served program', () => {
      expect(decideVersion('hub/0.0.1', any).accepted).toBe(true);
      expect(decideVersion('hub/9.9.9-rc.1', any).accepted).toBe(true);
    });

    test('still refuses a missing or malformed header and an unserved program, with * for the range', () => {
      for (const header of [undefined, 'garbage', 'cli/0.5.2']) {
        const answer = refusal(header, any);
        expect(answer.accepted).toEqual({ from: '*', to: '*' });
        expect(answer.receiver).toBe('agent/0.5.2');
      }
    });
  });
});

describe('the Agent policy', () => {
  test('a Hub at another version is told the update call brings the Agent to it', () => {
    const decision = decideVersion('hub/0.6.0', agentPolicy('0.5.2'));
    expect(decision.accepted).toBe(false);
    if (!decision.accepted) {
      expect(decision.answer.accepted).toEqual({ from: '0.5.2', to: '0.5.2' });
      expect(decision.answer.remedy).toContain('through the update call');
      expect(decision.answer.remedy).not.toContain('Update the agent');
    }
  });

  test('only the Hub at exactly the Agent version is accepted', () => {
    expect(decideVersion('hub/0.5.2', agentPolicy('0.5.2')).accepted).toBe(true);
    expect(decideVersion('cli/0.5.2', agentPolicy('0.5.2')).accepted).toBe(false);
  });
});
