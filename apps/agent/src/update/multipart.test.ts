import { describe, expect, test } from 'vite-plus/test';

import { boundaryOf, MultipartFramingError, MultipartReader } from './multipart.js';

const boundary = 'xYzBoUnDaRy';

// A stream that hands `text` over in pieces of `size` bytes, so a delimiter or a header can fall
// across two chunks.
function streamOf(bytes: Uint8Array, size = 7): ReadableStream<Uint8Array> {
  let at = 0;
  return new ReadableStream({
    pull: (controller) => {
      if (at >= bytes.length) {
        controller.close();
        return;
      }
      controller.enqueue(bytes.slice(at, at + size));
      at += size;
    },
  });
}

const encode = (text: string): Uint8Array => new TextEncoder().encode(text);

const body = (...parts: readonly string[]): string =>
  `${parts.map((part) => `--${boundary}\r\n${part}\r\n`).join('')}--${boundary}--\r\n`;

const part = (disposition: string, content: string, type?: string): string =>
  `Content-Disposition: ${disposition}\r\n${type === undefined ? '' : `Content-Type: ${type}\r\n`}\r\n${content}`;

// Reads every part of `text` whole, as name, filename, and content.
async function readAll(text: string | Uint8Array, framing = 64 * 1024, size = 7) {
  const reader = new MultipartReader(
    streamOf(typeof text === 'string' ? encode(text) : text, size),
    boundary,
    framing,
  );
  const parts: { name: string | undefined; filename: boolean; content: string }[] = [];
  // oxlint-disable-next-line eslint/no-await-in-loop -- parts are read in order.
  for (let head = await reader.nextPart(); head !== undefined; head = await reader.nextPart()) {
    const chunks: Uint8Array[] = [];
    // oxlint-disable-next-line eslint/no-await-in-loop -- parts are read in order.
    const read = await reader.readBody(1024, (chunk) => {
      chunks.push(chunk);
    });
    expect(read.overflow).toBe(false);
    parts.push({ ...head, content: Buffer.concat(chunks).toString('utf8') });
  }
  return parts;
}

describe('boundaryOf', () => {
  test.each([
    ['multipart/form-data; boundary=abc', 'abc'],
    ['Multipart/Form-Data; charset=utf-8; boundary="a b:c"', 'a b:c'],
    [`multipart/form-data; boundary=${'b'.repeat(70)}`, 'b'.repeat(70)],
  ])('reads the boundary of %s', (header, expected) => {
    expect(boundaryOf(header)).toBe(expected);
  });

  test.each([
    undefined,
    'application/json',
    'multipart/form-data',
    'multipart/mixed; boundary=abc',
    'multipart/form-data; boundary=',
    `multipart/form-data; boundary=${'b'.repeat(71)}`,
  ])('gives none for %s', (header) => {
    expect(boundaryOf(header)).toBeUndefined();
  });
});

describe('MultipartReader', () => {
  test('reads each part with its name, whether it has a filename, and its bytes', async () => {
    const text = body(
      part('form-data; name="manifest"', '{"a":1}', 'application/json'),
      part('form-data; name="agent"; filename="handspike-agent"', 'agent bytes\r\n--not-it'),
      part('form-data; name=cli; filename=handspike', ''),
    );
    for (const size of [1, 3, 7, 64, 4096]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- each size in turn.
      expect(await readAll(text, 64 * 1024, size)).toEqual([
        { content: '{"a":1}', filename: false, name: 'manifest' },
        { content: 'agent bytes\r\n--not-it', filename: true, name: 'agent' },
        { content: '', filename: true, name: 'cli' },
      ]);
    }
  });

  test('takes a preamble, transport padding, an epilogue, and header names in any case', async () => {
    const text = `a preamble\r\n--${boundary}  \t\r\ncontent-disposition: form-data; NAME="manifest"\r\n\r\n{}\r\n--${boundary}--\r\nan epilogue`;
    expect(await readAll(text)).toEqual([{ content: '{}', filename: false, name: 'manifest' }]);
  });

  test('reads a quoted name with an escaped quote, and a filename* as a filename', async () => {
    const text = body(part(`form-data; filename*=UTF-8''x; name="a\\"b"`, 'x'));
    expect(await readAll(text)).toEqual([{ content: 'x', filename: true, name: 'a"b' }]);
  });

  test('a part without a form-data disposition has no name', async () => {
    expect(await readAll(body(part('attachment; name="agent"', 'x')))).toEqual([
      { content: 'x', filename: false, name: undefined },
    ]);
    expect(await readAll(body('Content-Type: text/plain\r\n\r\nx'))).toEqual([
      { content: 'x', filename: false, name: undefined },
    ]);
  });

  test('a body with no parts gives none', async () => {
    expect(await readAll(`--${boundary}--`)).toEqual([]);
  });

  test('a part longer than its limit stops at the limit and says so', async () => {
    const reader = new MultipartReader(
      streamOf(encode(body(part('form-data; name="agent"; filename="a"', '0123456789')))),
      boundary,
      1024,
    );
    await reader.nextPart();
    const chunks: Uint8Array[] = [];
    const read = await reader.readBody(4, (chunk) => {
      chunks.push(chunk);
    });
    expect(read).toEqual({ length: 4, overflow: true });
    expect(Buffer.concat(chunks).toString()).toBe('0123');
  });

  test('a part exactly at its limit is read whole', async () => {
    const reader = new MultipartReader(
      streamOf(encode(body(part('form-data; name="agent"; filename="a"', '0123456789')))),
      boundary,
      1024,
    );
    await reader.nextPart();
    expect(await reader.readBody(10, () => {})).toEqual({ length: 10, overflow: false });
    expect(await reader.nextPart()).toBeUndefined();
  });

  test('waits for each chunk to be taken before it reads the next', async () => {
    const reader = new MultipartReader(
      streamOf(encode(body(part('form-data; name="agent"; filename="a"', 'x'.repeat(100)))), 10),
      boundary,
      1024,
    );
    await reader.nextPart();
    let taking = false;
    await reader.readBody(1000, async () => {
      expect(taking).toBe(false);
      taking = true;
      await Bun.sleep(1);
      taking = false;
    });
  });

  test.each([
    ['a body that ends inside a part', `--${boundary}\r\n${part('form-data; name="a"', 'x')}`],
    ['a body that ends inside the headers', `--${boundary}\r\nContent-Disposition: form`],
    ['a body with no boundary at all', 'just text'],
    ['a delimiter followed by neither a line end nor a close', `--${boundary}xx\r\n\r\n`],
    ['a header line with no colon', body('not a header\r\n\r\nx')],
  ])('%s is a framing error', async (_name, text) => {
    await expect(readAll(text)).rejects.toThrow(MultipartFramingError);
  });

  test('framing past its allowance is an error, the preamble, headers, and epilogue counted', async () => {
    const headers = part(`form-data; name="manifest"; x="${'h'.repeat(200)}"`, '{}');
    await expect(readAll(body(headers), 150)).rejects.toThrow(MultipartFramingError);
    expect(await readAll(body(headers), 400)).toHaveLength(1);
    await expect(readAll(`${'p'.repeat(300)}\r\n${body()}`, 200)).rejects.toThrow(
      MultipartFramingError,
    );
    await expect(readAll(`${body()}${'e'.repeat(300)}`, 200)).rejects.toThrow(
      MultipartFramingError,
    );
  });

  test('binary bytes pass through unchanged', async () => {
    const bytes = new Uint8Array(3000).map((_, index) => (index * 7919) % 256);
    const text = Buffer.concat([
      encode(`--${boundary}\r\nContent-Disposition: form-data; name="cli"; filename="c"\r\n\r\n`),
      bytes,
      encode(`\r\n--${boundary}--`),
    ]);
    const reader = new MultipartReader(streamOf(text, 333), boundary, 1024);
    await reader.nextPart();
    const chunks: Uint8Array[] = [];
    await reader.readBody(4000, (chunk) => {
      chunks.push(chunk);
    });
    expect(Buffer.concat(chunks).equals(Buffer.from(bytes))).toBe(true);
  });
});
