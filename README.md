# Handspike

Handspike pairs a machine with a Hub and tells you when it last checked in.
It runs on disposable machines during early development.

## Try it on one machine

Build the programs with `mise install`, `bun install` and `bun run --filter '*' --if-present build`. Use the binaries in each app’s `dist` directory on your PATH. The Hub needs OpenSSL on PATH. Use a private working directory and start each foreground process in a separate terminal there.

1. Start `handspike-hub serve --state ./hub`.
2. Run `handspike-hub pair node-a --state ./hub`. Keep the file at the printed path private. It contains the Node credential.
3. Run `handspike status --state ./hub`. Expect one unreported Node.
4. Run `handspike-agent serve --pairing ./hub/pairings/node-a.json`.
5. Repeat the status command. Check for `connected` and a UTC last-seen time. Stop the Agent to see `disconnected`. Start it again with the same file to reconnect.

For two machines, use a new Hub directory. Before pairing, start the Hub with `--listen` set to a specific address the Node can reach, such as `hub.example.com:7420`. Pair the Node in that directory. Copy only that Node’s pairing file to the Node over a trusted private channel. Leave the original in the Hub directory. The Hub needs it at every start. Keep the Node’s copy readable only by the Agent account. Anyone with a copy can impersonate that Node. Use a new Hub directory for a fresh start.

See the [principles](docs/principles.md), [architecture](docs/architecture.md), [glossary](docs/glossary.md) and [test rig](packages/test-rig/README.md).
