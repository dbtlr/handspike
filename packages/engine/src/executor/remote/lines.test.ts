import { describe, expect, test } from 'vite-plus/test';

import { linesOf, LongLineError, UnfinishedLineError, UnreadableLineError } from './lines.js';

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

  test('several lines in one chunk and an empty line', async () => {
    expect(await collect(linesOf(chunks('one\n\ntwo\n')))).toEqual(['one', '', 'two']);
  });

  test('a stream that ends inside a line gives the lines before it, then throws', async () => {
    const seen: string[] = [];
    const error = await (async () => {
      for await (const line of linesOf(chunks('one\n', '{"id":0,"method":"remove"'))) {
        seen.push(line);
      }
    })().catch((caught: unknown) => caught);
    expect(seen).toEqual(['one']);
    expect(error).toBeInstanceOf(UnfinishedLineError);
  });

  test('a line that is not valid UTF-8 throws an error that does not hold it', async () => {
    const error = await collect(linesOf(chunks('secret', [255], '\n'))).catch(
      (thrown: unknown) => thrown,
    );
    expect(error).toBeInstanceOf(UnreadableLineError);
    expect(String(error)).not.toContain('secret');
  });

  test('a line longer than the limit throws before it is put together', async () => {
    const error = await collect(linesOf(chunks('short\n', 'x'.repeat(6), 'y'.repeat(6)), 10)).catch(
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(LongLineError);
    expect(await collect(linesOf(chunks('0123456789\n'), 10))).toEqual(['0123456789']);
  });
});
