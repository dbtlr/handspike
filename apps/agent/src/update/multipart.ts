// A `multipart/form-data` reader that reads its body as it arrives (RFC 7578, RFC 2046 §5.1), for
// the update call (ADR-0041): Bun's `Request.formData()` holds the whole body in memory, and a body
// may carry two binaries of up to 4 GiB each. The reader holds at most one chunk of the stream and
// a delimiter's length of bytes besides, and hands each part's bytes to the caller as they come,
// waiting for the caller to take each chunk before it reads the next.
//
// Everything but the parts' contents is framing: the preamble before the first boundary, each
// delimiter with its transport padding and line end, each part's headers, and the epilogue after
// the close. The reader counts it all against one allowance and throws `MultipartFramingError` past
// it, so no body can make it read without bound outside the parts its caller bounds.

/** The body is not `multipart/form-data` the reader can read: cut short, or framing past its allowance. */
export class MultipartFramingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MultipartFramingError';
  }
}

/** A part's headers as the update call reads them. */
export type PartHead = {
  /** The `name` of its `form-data` disposition, or `undefined` when it has none. */
  readonly name: string | undefined;
  /** Whether its disposition gives a `filename` (or `filename*`). */
  readonly filename: boolean;
};

/** How much of a part's body `readBody` handed over, and whether the part ran past the limit. */
export type BodyRead = { readonly length: number; readonly overflow: boolean };

// What the reader uses of a stream's default reader.
type StreamReader = {
  readonly read: () => Promise<{ done: boolean; value?: Uint8Array | undefined }>;
  readonly cancel: () => Promise<void>;
};

// The bytes the framing is read by: `-`, carriage return, line feed, space, and tab.
const dash = 45;
const cr = 13;
const lf = 10;
const space = 32;
const tab = 9;

const crlf = Buffer.from('\r\n');
const headerEnd = Buffer.from('\r\n\r\n');

/**
 * The boundary of a `multipart/form-data` `Content-Type`, or `undefined` for another type or one
 * without a boundary of 1 to 70 characters (RFC 2046).
 */
export function boundaryOf(contentType: string | undefined): string | undefined {
  if (contentType === undefined) {
    return undefined;
  }
  const [type = '', ...rest] = contentType.split(';');
  if (type.trim().toLowerCase() !== 'multipart/form-data') {
    return undefined;
  }
  const boundary = parameters(`;${rest.join(';')}`).get('boundary');
  return boundary !== undefined && boundary.length > 0 && boundary.length <= 70
    ? boundary
    : undefined;
}

// The `; key=value` parameters of a header value, keys in lower case, quoted values unescaped.
function parameters(text: string): ReadonlyMap<string, string> {
  const found = new Map<string, string>();
  const pattern = /;\s*([^=;\s]+)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^;]*))/gu;
  for (const match of text.matchAll(pattern)) {
    const key = match[1]!.toLowerCase();
    const value = match[2] === undefined ? match[3]!.trim() : match[2].replaceAll(/\\(.)/gu, '$1');
    if (!found.has(key)) {
      found.set(key, value);
    }
  }
  return found;
}

// A part's head from its header block, one `name: value` per line.
function parseHead(block: string): PartHead {
  let disposition: string | undefined;
  for (const line of block.split('\r\n')) {
    const colon = line.indexOf(':');
    if (colon <= 0) {
      throw new MultipartFramingError('A part header has no name.');
    }
    if (line.slice(0, colon).trim().toLowerCase() === 'content-disposition') {
      disposition ??= line.slice(colon + 1).trim();
    }
  }
  if (disposition === undefined) {
    return { filename: false, name: undefined };
  }
  const [type = '', ...rest] = disposition.split(';');
  if (type.trim().toLowerCase() !== 'form-data') {
    return { filename: false, name: undefined };
  }
  const found = parameters(`;${rest.join(';')}`);
  return { filename: found.has('filename') || found.has('filename*'), name: found.get('name') };
}

/**
 * Reads a `multipart/form-data` body as it arrives: `nextPart` gives each part's head, then
 * `readBody` hands over its bytes, then `nextPart` again, until it gives `undefined` after the close
 * delimiter. Throws `MultipartFramingError` when the body ends early or its framing passes
 * `framingAllowance` bytes. After `readBody` reports an overflow the reader is spent.
 */
export class MultipartReader {
  readonly #reader: StreamReader;
  // The delimiter between parts: a line end, `--`, and the boundary.
  readonly #delimiter: Buffer;
  // Bytes read from the stream and not yet handed over or counted. It starts with the line end the
  // first delimiter lacks, which is not counted as framing.
  #buffer: Buffer = crlf;
  #ended = false;
  #framingLeft: number;
  #state: 'start' | 'body' | 'between' | 'done' | 'spent' = 'start';

  constructor(stream: ReadableStream<Uint8Array>, boundary: string, framingAllowance: number) {
    this.#reader = stream.getReader();
    this.#delimiter = Buffer.from(`\r\n--${boundary}`);
    this.#framingLeft = framingAllowance + crlf.length;
  }

  /** The next part's head, or `undefined` once the close delimiter is read. */
  async nextPart(): Promise<PartHead | undefined> {
    if (this.#state === 'start') {
      // The preamble, up to and through the first delimiter, is framing.
      await this.#skipThroughDelimiter();
      this.#state = 'between';
    }
    if (this.#state !== 'between') {
      throw new Error(`nextPart cannot be called in state ${this.#state}.`);
    }
    await this.#fill(2);
    if (this.#buffer[0] === dash && this.#buffer[1] === dash) {
      this.#frame(2);
      this.#state = 'done';
      await this.#drainEpilogue();
      return undefined;
    }
    // Transport padding, then the line end that starts the part's headers.
    for (;;) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- one byte at a time, bounded by framing.
      await this.#fill(1);
      const byte = this.#buffer[0];
      if (byte !== space && byte !== tab) {
        break;
      }
      this.#frame(1);
    }
    await this.#fill(2);
    if (this.#buffer[0] !== cr || this.#buffer[1] !== lf) {
      throw new MultipartFramingError('A delimiter is followed by neither a line end nor a close.');
    }
    this.#frame(2);
    // An empty header block is a line end right away; otherwise the block ends at a blank line.
    await this.#fill(2);
    let block = '';
    if (this.#buffer[0] === cr && this.#buffer[1] === lf) {
      this.#frame(2);
    } else {
      const end = await this.#find(headerEnd);
      block = this.#buffer.subarray(0, end).toString('utf8');
      this.#frame(end + headerEnd.length);
    }
    this.#state = 'body';
    return block === '' ? { filename: false, name: undefined } : parseHead(block);
  }

  /**
   * Hands the current part's bytes to `take`, in order, waiting for each call, until the next
   * delimiter, or until `limit` bytes are handed over and more follow, which is an overflow.
   */
  async readBody(
    limit: number,
    take: (chunk: Uint8Array) => void | Promise<void>,
  ): Promise<BodyRead> {
    if (this.#state !== 'body') {
      throw new Error(`readBody cannot be called in state ${this.#state}.`);
    }
    let length = 0;
    // Hands over `count` bytes from the buffer's front, or reports an overflow past `limit`.
    const hand = async (count: number): Promise<boolean> => {
      if (count === 0) {
        return true;
      }
      if (length + count > limit) {
        const room = limit - length;
        if (room > 0) {
          await take(this.#buffer.subarray(0, room));
        }
        length = limit;
        this.#state = 'spent';
        return false;
      }
      const chunk = this.#buffer.subarray(0, count);
      this.#buffer = this.#buffer.subarray(count);
      length += count;
      await take(chunk);
      return true;
    };
    for (;;) {
      const at = this.#buffer.indexOf(this.#delimiter);
      if (at !== -1) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- each chunk is taken before the next.
        if (!(await hand(at))) {
          return { length, overflow: true };
        }
        this.#frame(this.#delimiter.length);
        this.#state = 'between';
        return { length, overflow: false };
      }
      // Every byte but a delimiter's length less one is the part's, whatever comes next.
      const safe = Math.max(0, this.#buffer.length - (this.#delimiter.length - 1));
      // oxlint-disable-next-line eslint/no-await-in-loop -- each chunk is taken before the next.
      if (!(await hand(safe))) {
        return { length, overflow: true };
      }
      // oxlint-disable-next-line eslint/no-await-in-loop -- the stream is read in order.
      if (!(await this.#pull())) {
        throw new MultipartFramingError('The body ends inside a part.');
      }
    }
  }

  /** Stops reading the stream, as a caller does that answers before the body ends. */
  async cancel(): Promise<void> {
    this.#state = 'spent';
    try {
      await this.#reader.cancel();
    } catch {
      // A stream already closed or errored has nothing more to stop.
    }
  }

  // Reads the next chunk into the buffer; `false` at the stream's end.
  async #pull(): Promise<boolean> {
    if (this.#ended) {
      return false;
    }
    const { done, value } = await this.#reader.read();
    if (done || value === undefined) {
      this.#ended = true;
      return false;
    }
    this.#buffer =
      this.#buffer.length === 0 ? Buffer.from(value) : Buffer.concat([this.#buffer, value]);
    return true;
  }

  // Reads until the buffer holds `count` bytes; throws when the body ends first.
  async #fill(count: number): Promise<void> {
    while (this.#buffer.length < count) {
      // A framing run cannot hold more than its allowance, so a short read cannot grow without bound.
      this.#checkHeld();
      // oxlint-disable-next-line eslint/no-await-in-loop -- the stream is read in order.
      if (!(await this.#pull())) {
        throw new MultipartFramingError('The body ends inside its framing.');
      }
    }
  }

  // The index of `needle` in the buffer, reading as needed; framing bytes only, so bounded.
  async #find(needle: Buffer): Promise<number> {
    for (;;) {
      const at = this.#buffer.indexOf(needle);
      if (at !== -1) {
        if (at > this.#framingLeft) {
          throw new MultipartFramingError('The framing passes its allowance.');
        }
        return at;
      }
      this.#checkHeld();
      // oxlint-disable-next-line eslint/no-await-in-loop -- the stream is read in order.
      if (!(await this.#pull())) {
        throw new MultipartFramingError('The body ends inside its framing.');
      }
    }
  }

  // Throws when the framing held so far, not yet counted, already passes the allowance.
  #checkHeld(): void {
    if (this.#buffer.length > this.#framingLeft + this.#delimiter.length) {
      throw new MultipartFramingError('The framing passes its allowance.');
    }
  }

  // Counts `count` bytes at the buffer's front as framing and drops them.
  #frame(count: number): void {
    this.#framingLeft -= count;
    if (this.#framingLeft < 0) {
      throw new MultipartFramingError('The framing passes its allowance.');
    }
    this.#buffer = this.#buffer.subarray(count);
  }

  // Drops everything up to and through the next delimiter, as framing.
  async #skipThroughDelimiter(): Promise<void> {
    const at = await this.#find(this.#delimiter);
    this.#frame(at + this.#delimiter.length);
  }

  // Reads the epilogue to the stream's end, as framing.
  async #drainEpilogue(): Promise<void> {
    for (;;) {
      this.#frame(this.#buffer.length);
      // oxlint-disable-next-line eslint/no-await-in-loop -- the stream is read in order.
      if (!(await this.#pull())) {
        return;
      }
    }
  }
}
