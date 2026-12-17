import { expect, test } from 'vite-plus/test';

import {
  agentFrameLimit,
  callNames,
  hubFrameLimit,
  parseAnswer,
  parseCall,
  parseHello,
  parseProbe,
  parseReply,
  unauthenticatedCloseCode,
  unauthenticatedCloseReason,
  writeAnswer,
  writeCall,
  writeHello,
  writeProbe,
  writeReply,
} from './connection.js';
import { newCredential } from './credential.js';
import { maxRunBytes } from './run.js';

// The frames of the Agent connection (ADR-0054): each kind written and read back, and every
// frame a reader cannot take read as `undefined`, never thrown.

const id = '0b6f3c2e-8f4d-4a7b-9c1d-2e3f4a5b6c7d';

test('the limits hold the largest run call and every answer, and the refusal is 1008', () => {
  expect(agentFrameLimit).toBe(maxRunBytes + 4096);
  expect(hubFrameLimit).toBe(64 * 1024);
  expect(callNames).toEqual(['run', 'withdraw', 'status', 'inventory', 'update', 'network']);
  expect([unauthenticatedCloseCode, unauthenticatedCloseReason]).toEqual([1008, 'unauthenticated']);
});

test('a hello carries the Hub party as the header writes it, and the credential', () => {
  const credential = newCredential('hub');
  const frame = writeHello({ program: 'hub', version: '0.6.0' }, credential);
  expect(frame).toBe(`hello hub/0.6.0 ${credential}`);
  expect(parseHello(frame)).toEqual({
    credential,
    party: { program: 'hub', version: '0.6.0' },
    text: 'hub/0.6.0',
  });
});

test.each([
  'hello',
  'hello hub/0.6.0',
  'hello hub/0.6 credential',
  'hello hub/0.6.0 credential extra',
  'hello  hub/0.6.0 credential',
  'hello hub/0.6.0 ',
  'probe hub/0.6.0 credential',
  '',
])('a hello that cannot be read is undefined: %j', (frame) => {
  expect(parseHello(frame)).toBeUndefined();
});

test('a probe and its reply carry one UUID', () => {
  expect(writeProbe(id)).toBe(`probe ${id}`);
  expect(parseProbe(`probe ${id}`)).toBe(id);
  expect(writeReply(id)).toBe(`reply ${id}`);
  expect(parseReply(`reply ${id}`)).toBe(id);
  expect(parseProbe(`reply ${id}`)).toBeUndefined();
  expect(parseProbe('probe not-a-uuid')).toBeUndefined();
  expect(parseReply(`reply ${id} `)).toBeUndefined();
});

test('a call carries its id, name, and body when it has one', () => {
  expect(parseCall(writeCall({ body: { run: 'r' }, id, name: 'run' }))).toEqual({
    body: { run: 'r' },
    id,
    name: 'run',
  });
  const status = writeCall({ id, name: 'status' });
  expect(JSON.parse(status.slice(5))).toEqual({ id, name: 'status' });
  expect(parseCall(status)).toEqual({ body: undefined, id, name: 'status' });
});

test('a call gives its id even when its name is missing or not a string', () => {
  expect(parseCall(`call ${JSON.stringify({ id })}`)).toEqual({
    body: undefined,
    id,
    name: undefined,
  });
  expect(parseCall(`call ${JSON.stringify({ id, name: 7 })}`)).toMatchObject({
    id,
    name: undefined,
  });
});

test.each([
  'call',
  'call ',
  'call {',
  'call []',
  'call null',
  `call ${JSON.stringify({ name: 'run' })}`,
  `call ${JSON.stringify({ id: 'not-a-uuid', name: 'run' })}`,
  `call ${JSON.stringify({ id: 7, name: 'run' })}`,
  `answer ${JSON.stringify({ id, name: 'run' })}`,
])('a call without a readable id is undefined: %j', (frame) => {
  expect(parseCall(frame)).toBeUndefined();
});

test('an answer carries the call id, a status, and a body when it has one', () => {
  expect(parseAnswer(writeAnswer({ body: { code: 'not_found' }, id, status: 404 }))).toEqual({
    body: { code: 'not_found' },
    id,
    status: 404,
  });
  const empty = writeAnswer({ id, status: 202 });
  expect(JSON.parse(empty.slice(7))).toEqual({ id, status: 202 });
  expect(parseAnswer(empty)).toEqual({ body: undefined, id, status: 202 });
});

test.each([
  'answer {',
  `answer ${JSON.stringify({ id, status: '200' })}`,
  `answer ${JSON.stringify({ id, status: 200.5 })}`,
  `answer ${JSON.stringify({ id, status: 99 })}`,
  `answer ${JSON.stringify({ id, status: 600 })}`,
  `answer ${JSON.stringify({ status: 200 })}`,
  `call ${JSON.stringify({ id, status: 200 })}`,
])('an answer that cannot be read is undefined: %j', (frame) => {
  expect(parseAnswer(frame)).toBeUndefined();
});
