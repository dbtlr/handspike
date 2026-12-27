# Handspike

Handspike pairs a machine with a Hub and shows when it last checked in. Opted-in machines can also run trusted inventory recipes.
It runs on disposable machines during early development.

## Try it on one machine

Build the programs with `mise install`, `bun install` and `bun run --filter '*' --if-present build`. Use the binaries in each app’s `dist` directory on your PATH. The Hub needs OpenSSL on PATH. Use a private working directory and start each foreground process in a separate terminal there.

1. Start `handspike-hub serve --state ./hub`.
2. Run `handspike-hub pair node-a --state ./hub`. Keep the file at the printed path private. It contains the Node credential.
3. Run `handspike status --state ./hub`. Expect one unreported Node.
4. Run `handspike-agent serve --pairing ./hub/pairings/node-a.json`.
5. Repeat the status command. Check for `connected` and a UTC last-seen time. Stop the Agent to see `disconnected`. Start it again with the same file to reconnect.

For two machines, use a new Hub directory. Before pairing, start the Hub with `--listen` set to a specific address the Node can reach, such as `hub.example.com:7420`. Pair the Node in that directory. Copy only that Node’s pairing file to the Node over a trusted private channel. Leave the original in the Hub directory. The Hub needs it at every start. Keep the Node’s copy readable only by the Agent account. Anyone with a copy can impersonate that Node. Use a new Hub directory for a fresh start.

## Read Homebrew inventory

Start with the [example workspace](examples/inventory). From the checkout root, copy it into a new directory beside your private Hub state. The following commands use an empty working directory named `demo`.

```sh
demo="$PWD/../demo"
mkdir -m 700 "$demo" && cp -R examples/inventory "$demo/fleet"
(cd packages/api && bun pm pack --filename "$demo/fleet/api.tgz")
cd "$demo/fleet"
printf '%s\n' '{"name":"example-fleet","private":true}' > package.json
bun add ./api.tgz zod@4
cd ..
```

Edit `fleet/fleet.json` to list your disposable Nodes. For the one-machine example, keep only `node-a`, remove the `build` group and set the OS and account to the ones that own Homebrew. Keep the `dev` tag. Start the Hub and pair as above, adding `--fleet ./fleet` to the Hub serve command. Start the Agent under the selected account with `--inventory-as user`, replacing `user` with that account. This trusts the Hub and the recipe author to run code with that account’s permissions.

Run `handspike inventory --state ./hub --recipe homebrew --refresh` to read installed packages and available updates. Omit `--refresh` to see the saved evidence, even when a Node is offline. For MCP, start `handspike mcp` over standard input and output and call `inventory` with `state`, `recipe` and optionally `refresh`. See the [recipe and evidence contract](docs/inventory.md) for selection, account switching and how to distinguish a failed attempt from a complete empty inventory.

See the [principles](docs/principles.md), [architecture](docs/architecture.md), [glossary](docs/glossary.md) and [test rig](packages/test-rig/README.md).
