import { findNodeAtLocation, parseTree } from 'jsonc-parser';
import type { Node, ParseError } from 'jsonc-parser';

import type { Edit } from './hold.js';
import { inline, newline, replace } from './splice.js';
import type { Span } from './splice.js';

function checkDuplicates(node: Node) {
  const seen = new Set<string>();
  for (const child of node.children ?? []) {
    if (child.type === 'property') {
      const name = child.children![0]!.value as string;
      if (seen.has(name)) {
        throw new Error('duplicate key');
      }
      seen.add(name);
    }
    checkDuplicates(child);
  }
}

export function readJson(text: string): unknown {
  const errors: ParseError[] = [];
  const tree = parseTree(text, errors, { disallowComments: true });
  if (!tree || errors.length) {
    throw new Error('invalid JSON');
  }
  checkDuplicates(tree);
  return JSON.parse(text);
}

function span(node: Node): Span {
  return [node.offset, node.offset + node.length];
}

function colon(text: string, property: Node | undefined) {
  if (property?.type !== 'property') {
    return ': ';
  }
  const [name, value] = property.children!;
  return text.slice(span(name!)[1], value!.offset);
}

export function editJson(text: string, edit: Edit) {
  const tree = parseTree(text)!;
  const { key, value } = edit;
  const parent = findNodeAtLocation(tree, key.slice(0, -1));
  if (!parent?.children) {
    throw new Error('missing JSON collection');
  }
  const items = parent.children;
  const node = findNodeAtLocation(tree, key);
  if (node) {
    if (value !== undefined) {
      return replace(text, span(node), JSON.stringify(value));
    }
    const index = items.indexOf(node.parent?.type === 'property' ? node.parent : node);
    return inline(text, parent.offset, items.map(span), index, undefined);
  }
  if (value === undefined) {
    throw new Error('missing JSON member');
  }
  const name = key.at(-1);
  const last = items.at(-1);
  const entry =
    (typeof name === 'number' ? '' : JSON.stringify(name) + colon(text, last)) +
    JSON.stringify(value);
  const at = last ? span(last)[1] : parent.offset + 1;
  const first = items[0];
  const leading = text.slice(parent.offset + 1, first?.offset ?? span(parent)[1] - 1);
  let separator = last ? ',' : '';
  if (leading.includes('\n')) {
    const indent = leading.slice(leading.lastIndexOf('\n') + 1);
    separator += newline(text) + indent + (first ? '' : '  ');
  } else if (last) {
    const previous = items.at(-2);
    separator += previous ? text.slice(span(previous)[1] + 1, last.offset) : leading;
  }
  return replace(text, [at, at], separator + entry);
}
