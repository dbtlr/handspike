import { parseTOML } from 'toml-eslint-parser';
import type { AST } from 'toml-eslint-parser';

import { isTable } from '../capture/home.js';
import type { Edit } from './hold.js';
import { inline, newline, removeLine, replace } from './splice.js';

const quote = (name: string) => (/^[\w-]+$/u.test(name) ? name : JSON.stringify(name));

function literal(value: unknown): string {
  if (value === null) {
    throw new Error('arrays cannot contain null and TOML has no null value');
  }
  if (Array.isArray(value)) {
    return `[${value.map(literal).join(', ')}]`;
  }
  if (isTable(value)) {
    return `{${Object.entries(value)
      .map(([name, v]) => `${quote(name)} = ${literal(v)}`)
      .join(', ')}}`;
  }
  return JSON.stringify(value);
}

function prefix(key: (string | number)[], names: (string | number)[]) {
  return names.every((name, i) => key[i] === name);
}

function checkComments(text: string, node: { range: [number, number] }) {
  const source = text.slice(...node.range);
  if (/\n/u.test(source) && source.includes('#')) {
    throw new Error('cannot replace a value containing comments');
  }
}

function assignment(
  text: string,
  pairs: AST.TOMLKeyValue[],
  { key, value }: Edit,
  container?: AST.TOMLInlineTable,
): string | undefined {
  for (const [i, pair] of pairs.entries()) {
    const names = pair.key.keys.map((k) => (k.type === 'TOMLBare' ? k.name : k.value));
    if (!prefix(key, names)) {
      continue;
    }
    const rest = key.slice(names.length);
    const node = pair.value;
    if (!rest.length) {
      checkComments(text, node);
      if (value !== undefined) {
        return replace(text, node.range, literal(value));
      }
      return container
        ? inline(
            text,
            container.range[0],
            pairs.map((p) => p.range),
            i,
            undefined,
          )
        : removeLine(text, pair.range);
    }
    if (node.type === 'TOMLArray' && typeof rest[0] === 'number') {
      const member = node.elements[rest[0]];
      if (member) {
        checkComments(text, member);
      }
      return inline(
        text,
        node.range[0],
        node.elements.map((v) => v.range),
        rest[0],
        value === undefined ? undefined : literal(value),
      );
    }
    if (node.type === 'TOMLInlineTable') {
      return assignment(text, node.body, { key: rest, value }, node);
    }
    throw new Error('cannot edit this TOML value');
  }
  if (!container) {
    return;
  }
  if (value === undefined) {
    throw new Error('cannot identify the TOML entry');
  }
  return inline(
    text,
    container.range[0],
    pairs.map((p) => p.range),
    pairs.length,
    line(key, value),
  );
}

function line(key: Edit['key'], value: unknown) {
  return `${key.map((name) => quote(String(name))).join('.')} = ${literal(value)}`;
}

export function editToml(text: string, edit: Edit) {
  const body = parseTOML(text).body[0].body;
  const tables = body.filter((node) => node.type === 'TOMLTable');
  const selected = tables
    .filter((node) => prefix(edit.key, node.resolvedKey))
    .toSorted((a, b) => b.resolvedKey.length - a.resolvedKey.length)[0];
  const key = edit.key.slice(selected?.resolvedKey.length ?? 0);
  if (!key.length) {
    throw new Error('cannot replace a TOML table header');
  }
  const pairs = selected?.body ?? body.filter((node) => node.type === 'TOMLKeyValue');
  const changed = assignment(text, pairs, { key, value: edit.value });
  if (changed !== undefined) {
    return changed;
  }
  if (edit.value === undefined) {
    throw new Error('cannot identify the TOML assignment');
  }
  const next = tables[selected ? tables.indexOf(selected) + 1 : 0];
  const at = next ? text.lastIndexOf('\n', next.range[0] - 1) + 1 : text.length;
  const eol = newline(text);
  const padding = at > 0 && text[at - 1] !== '\n' ? eol : '';
  return replace(text, [at, at], padding + line(key, edit.value) + eol);
}
