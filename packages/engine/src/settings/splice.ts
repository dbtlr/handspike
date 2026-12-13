export type Span = [number, number];

export function replace(text: string, [start, end]: Span, value: string) {
  return text.slice(0, start) + value + text.slice(end);
}

export function newline(text: string) {
  return text.includes('\r\n') ? '\r\n' : '\n';
}

// Edit only the selected member and its comma. Comments in a separator belong to the file.
export function inline(
  text: string,
  start: number,
  items: Span[],
  index: number,
  addition: string | undefined,
) {
  if (addition !== undefined) {
    const end = items.at(-1)?.[1] ?? start + 1;
    return replace(text, [end, end], (items.length ? ', ' : '') + addition);
  }
  const item = items[index]!;
  const before = items[index - 1];
  const after = items[index + 1];
  if (!before && !after) {
    const comma = /^\s*,/u.exec(text.slice(item[1]));
    return replace(text, [item[0], item[1] + (comma?.[0].length ?? 0)], '');
  }
  const left = before ? before[1] : item[1];
  const right = before ? item[0] : after![0];
  const separator = text.slice(left, right);
  if (!/^\s*,\s*$/u.test(separator)) {
    throw new Error('ambiguous separator');
  }
  return replace(text, [before ? left : item[0], before ? item[1] : right], '');
}

// Keep a trailing comment as its own line when removing an assignment.
export function removeLine(text: string, [start, end]: Span) {
  const line = text.lastIndexOf('\n', start - 1) + 1;
  if (text.slice(line, start).trim()) {
    throw new Error('ambiguous line');
  }
  const tail = text.indexOf('\n', end);
  const next = tail === -1 ? text.length : tail + 1;
  if (text.slice(end, next).trim()) {
    return replace(text, [start, end], '');
  }
  return replace(text, [line, next], '');
}
