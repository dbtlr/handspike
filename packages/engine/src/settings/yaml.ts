import { isMap, isNode, isSeq, parseDocument } from 'yaml';

import type { Edit } from './hold.js';
import { inline, newline, removeLine, replace } from './splice.js';
import type { Span } from './splice.js';

function range(node: unknown): Span {
  if (!isNode(node) || !node.range) {
    throw new Error('ambiguous YAML node');
  }
  return [node.range[0], node.range[1]];
}

function indentation(text: string, start: number) {
  const line = text.lastIndexOf('\n', start - 1) + 1;
  const indent = text.slice(line, start);
  if (indent.trim()) {
    throw new Error('ambiguous YAML indentation');
  }
  return indent;
}

function member(name: string | number, value: unknown) {
  return (typeof name === 'number' ? '- ' : `${JSON.stringify(name)}: `) + JSON.stringify(value);
}

export function editYaml(text: string, edit: Edit) {
  const doc = parseDocument(text, { stringKeys: true });
  const { key, value } = edit;
  const parent = doc.getIn(key.slice(0, -1), true);
  if (!isMap(parent) && !isSeq(parent)) {
    throw new Error('expected a YAML collection');
  }
  const name = key.at(-1)!;
  const present = doc.getIn(key, true);
  if (isNode(present)) {
    const [start, end] = range(present);
    const source = text.slice(start, end);
    if (source.includes('\n') && source.includes('#')) {
      throw new Error('cannot replace a YAML value containing comments');
    }
    if (value !== undefined) {
      const tail = source.endsWith('\n') ? newline(text) : '';
      return replace(text, [start, end], (start === end ? ' ' : '') + JSON.stringify(value) + tail);
    }
  }
  const [start, end] = range(parent);
  const index = isMap(parent)
    ? parent.items.findIndex((pair) => pair.value === present)
    : Number(name);
  const spans: Span[] = isMap(parent)
    ? parent.items.map((pair) => [range(pair.key)[0], range(pair.value)[1]])
    : parent.items.map(range);
  // The colon and comments before a block value lie outside the value's source range.
  const comments =
    value === undefined && isMap(parent)
      ? text.slice(range(parent.items[index]!.key)[1], range(present)[0]).match(/#[^\r\n]*/gu)
      : null;
  if (parent.flow) {
    if (comments) {
      throw new Error('cannot remove a flow entry containing comments');
    }
    return inline(text, start, spans, index, value === undefined ? undefined : member(name, value));
  }
  const indent = indentation(text, start);
  if (value !== undefined) {
    const eol = newline(text);
    return replace(
      text,
      [end, end],
      (text[end - 1] === '\n' ? '' : eol) + indent + member(name, value) + eol,
    );
  }
  let [from, to] = spans[index]!;
  if (isSeq(parent)) {
    const line = text.lastIndexOf('\n', from - 1) + 1;
    if (!/^\s*-\s*$/u.test(text.slice(line, from))) {
      throw new Error('ambiguous YAML sequence');
    }
    from = line + indent.length;
  }
  if (text[to - 1] === '\n') {
    to -= newline(text).length;
  }
  if (comments || spans.length === 1) {
    const lines: string[] = comments ?? [];
    if (spans.length === 1) {
      lines.push(isSeq(parent) ? '[]' : '{}');
    }
    return replace(text, [from, to], lines.join(newline(text) + indent));
  }
  return removeLine(text, [from, to]);
}
