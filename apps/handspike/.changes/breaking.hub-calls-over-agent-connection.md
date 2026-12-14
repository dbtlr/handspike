- Change the Hub to call an Agent only over the Agent connection the Agent opened. The run call, the withdrawal, the status call, the inventory refresh and the update call travel there, and the Hub never calls the Agent's listener.
- Remove `--agent-url` from `handspike-hub node approve`. The Hub stores no Agent address.
- Remove `--fleet` from `handspike-hub node apply`. The serving Hub plans from the checkout `handspike-hub serve --fleet` was started with.
- Change `handspike-hub node apply`, `node update` and `node inventory --refresh` to hand their work to the serving Hub, so each needs `handspike-hub serve` to be running.
- Remove `--builds`, `--update-call-bound` and `--reinstall-bound` from `handspike-hub node update`. The serving Hub runs the steps with the values `handspike-hub serve` was started with.
- Change the Agent's `--listen` to accept only a loopback address. Its listener serves only health.

### Migration

**Affected surface.** Operators who give `--agent-url` to `node approve`, give `--fleet` to `node apply`, run `node apply`, `node update` or `node inventory --refresh` without a serving Hub, or run an Agent with a `--listen` address that is not a loopback address. Every Agent installed before this change.

**Why.** The Hub's calls then need no address for the Agent, no plain HTTP and no route from the Hub to the Node. A Node needs only a route out to the Hub.

**Before and after.**

```sh
handspike-hub node approve node-a --code <code> --agent-url http://node-a.example.com:7421
handspike-hub node approve node-a --code <code>
handspike-hub node apply node-a --fleet ./checkout
handspike-hub node apply node-a
```

**Steps.**

1. Remove `--agent-url` from each `node approve` command, and `--fleet` from each `node apply` command.
2. Start `handspike-hub serve --fleet <checkout>` and keep it running while you run `node apply`, `node update` or `node inventory --refresh`.
3. Set each Agent's `--listen` to a loopback address, such as `127.0.0.1:7421`, or leave the default.
4. Install again each Agent that was installed before this change.

**Validation.** Run `handspike-hub node list` and check that each Node shows `ready`, then run `handspike-hub node inventory <node> --refresh` and check that it succeeds.
