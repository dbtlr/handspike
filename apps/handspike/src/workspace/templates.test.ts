import { expect, test } from 'bun:test';
/// <reference types="bun" />
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { resolveTemplates, templateQuestions } from './templates.js';

test('template questions come from copier.yml, skipping settings and the values handspike passes', async () => {
  const source = mkdtempSync(join(tmpdir(), 'handspike-tpl-'));
  writeFileSync(
    join(source, 'copier.yml'),
    [
      '_answers_file: .copier-answers.bun.yml',
      'name: { type: str }',
      'description: { type: str, default: "" }',
      'cli: { type: bool, default: false, help: Add a bin entry }',
      'runtime: { type: str, choices: [bun, node], default: bun }',
      'port: { type: int, help: Dev server port, when: "{{ cli == false }}" }',
      'license: MIT',
    ].join('\n'),
  );
  expect(await templateQuestions({ name: 'bun', source, description: '' })).toEqual([
    {
      name: 'cli',
      template: 'bun',
      type: 'boolean',
      required: false,
      default: 'false',
      choices: ['true', 'false'],
      help: 'Add a bin entry',
    },
    {
      name: 'runtime',
      template: 'bun',
      type: 'choice',
      required: false,
      default: 'bun',
      choices: ['bun', 'node'],
      help: '',
    },
    {
      name: 'port',
      template: 'bun',
      type: 'string',
      required: true,
      help: 'Dev server port',
      when: '{{ cli == false }}',
    },
    { name: 'license', template: 'bun', type: 'string', required: false, default: 'MIT', help: '' },
  ]);
});

test('template sources resolve against the handspike repo', () => {
  const resolved = resolveTemplates(
    {
      templates: {
        common: { source: 'templates/common' },
        templates: [{ name: 'bun', source: 'templates/bun', description: 'Bun' }],
      },
    },
    '/handspike',
  );
  expect(resolved.common).toEqual({
    name: 'common',
    source: '/handspike/templates/common',
    description: '',
  });
  expect(resolved.stacks).toEqual([
    { name: 'bun', source: '/handspike/templates/bun', description: 'Bun' },
  ]);
});
