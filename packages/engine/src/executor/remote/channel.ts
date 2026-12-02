// The seam between a transport and the protocol's client (ADR-0045): one session with an `executor`
// command, as lines. The SSH transport on the Hub makes one per executor; a test makes one in
// memory or over a local child process.

/** One session with an `executor` command, carried as lines of the protocol (protocol.ts). */
export type Channel = {
  /** Sends one message; the channel adds the newline that ends it. */
  send: (line: string) => void;
  /** Ends what the client sends, which asks the server to end its programs and answer. */
  end: () => void;
  /** Each line the server sends, without its newline, until the server's stream ends. */
  lines: AsyncIterable<string>;
};
