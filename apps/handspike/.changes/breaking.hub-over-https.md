- Change the CLI to reach the Hub only over HTTPS, and to verify the Hub by the trust anchor its credential file holds before it presents its credential. A credential file without a trust anchor or with a plain HTTP origin is not a pairing, and the CLI says that the Node must be paired again.

### Migration

**Affected surface.** Every Node paired with a pairing bundle from `handspike-hub node pair`, whose CLI credential file holds no trust anchor and names a plain HTTP Hub origin.

**Why.** An address alone does not prove which Hub answers. The CLI now knows the Hub by its trust anchor, which the Agent takes at pairing and writes into the CLI's credential file.

**Before and after.** Before, the Hub's `node pair` printed a bundle that the Agent's `pair` read. After, the Agent's `pair` sends a pairing request and shows a pairing code, and an operator gives that code to `handspike-hub node approve` on the Hub:

```sh
handspike-hub node pair node-a --hub-url http://hub.example.com:7420 | handspike-agent pair
handspike-agent pair --hub https://hub.example.com:7420 --node node-a
handspike-hub node approve node-a --code <code>
```

**Steps.**

1. Stop the Node's Agent.
2. On the Node, run `handspike-agent pair --hub <https origin> --node <node>` as the account the Agent runs as.
3. On the Hub, run `handspike-hub node approve <node> --code <code>` with the code `pair` shows, and `--agent-url` when the Hub pushes runs to the Agent.
4. Start the Agent again once `pair` says the Node is paired.

**Validation.** Run `handspike state` on the Node and check that it names the Node.
