// Turns a byte stream into the lines of the remote executor protocol (protocol.ts), for the
// `executor` command's standard input and for a channel over a child program's output.

/** A line of the stream is not valid UTF-8. The error never holds the line. */
export class UnreadableLineError extends Error {
  constructor() {
    super('A line of the stream is not valid UTF-8.');
    this.name = 'UnreadableLineError';
  }
}

/**
 * The stream ended inside a line: bytes after the last newline. Every message ends with a
 * newline, so such bytes are a message cut short, and never read as one.
 */
export class UnfinishedLineError extends Error {
  constructor() {
    super('The stream ended inside a line, before its newline.');
    this.name = 'UnfinishedLineError';
  }
}

/**
 * The most bytes one line may hold: 256 MiB. A peer that writes on without a newline, such as a
 * broken or compromised far machine, then ends its session instead of growing the reader's memory
 * until it fails. It bounds a message, and so a file a `readFile` answer or a `writeFile` call
 * carries, as base64, at about 190 MiB.
 */
export const lineLimit = 256 * 1024 * 1024;

/** A line grew past `lineLimit` before its newline. The error never holds the line. */
export class LongLineError extends Error {
  constructor() {
    super(`A line of the stream grew past ${lineLimit} bytes before its newline.`);
    this.name = 'LongLineError';
  }
}

/** The byte that ends a message: '\n'. */
const newline = 10;

/** Decodes one line strictly, so that no byte is replaced by a character that names another. */
function decodeLine(parts: readonly Uint8Array[]): string {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Buffer.concat(parts));
  } catch {
    throw new UnreadableLineError();
  }
}

/**
 * Each line of the stream, without its newline, decoded as UTF-8. Bytes after the last newline
 * throw `UnfinishedLineError` once the stream ends: a message cut short is never read. A line that
 * is not valid UTF-8 throws `UnreadableLineError`, and one longer than `limit` bytes throws
 * `LongLineError` as soon as it passes it. A line that spans
 * many chunks is put together once, when its newline arrives.
 */
export async function* linesOf(
  stream: AsyncIterable<Uint8Array | string>,
  limit = lineLimit,
): AsyncGenerator<string, void, undefined> {
  let pending: Uint8Array[] = [];
  let held = 0;
  for await (const chunk of stream) {
    let bytes = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
    let end = bytes.indexOf(newline);
    while (end !== -1) {
      if (held + end > limit) {
        throw new LongLineError();
      }
      pending.push(bytes.subarray(0, end));
      yield decodeLine(pending);
      pending = [];
      held = 0;
      bytes = bytes.subarray(end + 1);
      end = bytes.indexOf(newline);
    }
    if (bytes.length > 0) {
      held += bytes.length;
      if (held > limit) {
        throw new LongLineError();
      }
      pending.push(bytes);
    }
  }
  if (pending.length > 0) {
    throw new UnfinishedLineError();
  }
}
