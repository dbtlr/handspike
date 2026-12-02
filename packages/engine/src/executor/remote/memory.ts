import type { Channel } from './channel.js';

/** Lines one side sends and the other reads, in order, until the sender ends them. One reader. */
export class LineQueue implements AsyncIterable<string> {
  readonly #lines: string[] = [];
  #wake: (() => void) | undefined;
  #ended = false;

  /** Adds a line. A line sent after the end is dropped, as a closed stream drops it. */
  push(line: string): void {
    if (this.#ended) {
      return;
    }
    this.#lines.push(line);
    this.#wake?.();
  }

  /** Ends the lines; the reader gets those already sent, then the end. */
  end(): void {
    this.#ended = true;
    this.#wake?.();
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<string, void, undefined> {
    for (;;) {
      const line = this.#lines.shift();
      if (line !== undefined) {
        yield line;
      } else if (this.#ended) {
        return;
      } else {
        const { promise, resolve } = Promise.withResolvers<void>();
        this.#wake = resolve;
        await promise;
        this.#wake = undefined;
      }
    }
  }
}

/** The server's end of an in-memory session: the calls it reads, and where its lines go. */
export type MemoryServerEnd = {
  input: AsyncIterable<string>;
  send: (line: string) => void;
  /** Ends what the server sends, as its process exiting ends its output. */
  end: () => void;
};

/** A client's `Channel` and a server's end joined in memory, for tests of the protocol. */
export function memoryChannel(): { channel: Channel; server: MemoryServerEnd } {
  const toServer = new LineQueue();
  const toClient = new LineQueue();
  return {
    channel: {
      send: (line) => toServer.push(line),
      end: () => toServer.end(),
      lines: toClient,
    },
    server: {
      input: toServer,
      send: (line) => toClient.push(line),
      end: () => toClient.end(),
    },
  };
}
