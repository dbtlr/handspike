import { describe, expect, test } from 'vite-plus/test';

import { linesOf, UnreadableLineError } from './lines.js';

async function* chunks(...parts: (string | number[])[]): AsyncGenerator<Uint8Array> {
  for (const part of parts) {
    yield typeof part === 'string' ? new TextEncoder().encode(part) : new Uint8Array(part);
  }
}

async function collect(lines: AsyncIterable<string>): Promise<string[]> {
  const out: string[] = [];
  for await (const line of lines) {
    out.push(line);
  }
  return out;
}

describe('the lines of a stream', () => {
  test('a line split across chunks, and a character split across them, come out whole', async () => {
    const e = [...new TextEncoder().encode('é')];
    expect(
      await collect(linesOf(chunks('{"a"', ':1}\n{"b":', [e[0] ?? 0], [e[1] ?? 0, 10]))),
    ).toEqual(['{"a":1}', '{"b":é']);
  });

  test('several lines in one chunk, an empty line, and a last line with no newline', async () => {
    expect(await collect(linesOf(chunks('one\n\ntwo\nthree')))).toEqual([
      'one',
      '',
      'two',
      'three',
    ]);
  });

  test('a line that is not valid UTF-8 throws an error that does not hold it', async () => {
    const error = await collect(linesOf(chunks('secret', [255], '\n'))).catch(
      (thrown: unknown) => thrown,
    );
    expect(error).toBeInstanceOf(UnreadableLineError);
    expect(String(error)).not.toContain('secret');
  });
});
