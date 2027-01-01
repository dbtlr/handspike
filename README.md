# Handspike

Handspike pairs a machine with a Hub and shows when it last checked in. Opted-in machines can run trusted inventory recipes and apply reviewed changes.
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

## Review a Homebrew change

On a disposable Node with Homebrew, use the workspace above and replace the example groups with one group naming a real test formula. Remove the `quick` schedule, which names a group you replaced. Use the canonical name from the formula or cask definition, including the tap for third-party packages. For installed packages, check `brew list --formula --full-name` or `brew list --cask --full-name`. An alias can install under another name and leave the outcome uncertain. Keep the same recipe entry and target selector.

1. Run `handspike plan --state ./hub --recipe homebrew`. With inventory access alone, the preview explains what would happen without issuing an apply ID.
2. To allow changes, restart the Agent with the same arguments plus `--allow-apply`. Plan again. Check the Node, account, actions, observed versions and selection reasons. Adoption accepts an existing installation without reinstalling it.
3. Run `handspike apply --state ./hub --recipe homebrew --plan <id>` with the reviewed Node’s ID. Check the outcome. A refusal stops the batch. After an uncertain result, inspect the Node before making another plan. If the Node is away, its plan has no steps, and applying its ID leaves the attempt `owed`. When the Node returns, the Hub brings it to what `fleet.json` says then.
4. Run `handspike history --state ./hub --recipe homebrew` to see the dated attempts. Plan again to check for remaining changes.

Removing the last selection of a managed package proposes an uninstall, including for an adopted package. To leave it installed, generate a separate plan with `--node node-a --hand-back` instead. Review that plan before applying. An inventory refresh never approves changes. See [work owed to a Node](docs/owed.md) for Nodes that are away and for work that was interrupted, and use `handspike history --owed` and `handspike cancel` to list and withdraw it. See [reviewed changes](docs/changes.md) for withdrawal, verification and failure handling. If another updater already maintains the packages, [hand them over](docs/handover.md) first. The same commands are available over operator MCP.

## Update on request or on a schedule

By default a task upgrades only packages that a reviewed plan already adopted or installed. A schedule can use the input `{"all":true}` to upgrade every installed formula. A task never changes which packages are managed.

1. Preview with `handspike run --state ./hub --recipe homebrew --task update --input '{"formulae":["gh"]}' --preview`. Leave out `--input` to cover every managed formula.
2. Run the same command without `--preview`. The Agent needs `--allow-apply`. The result lists each upgrade, anything held back and other packages that moved with it.
3. Run `handspike run --state ./hub --recipe homebrew --task inspect`, then `handspike findings --state ./hub --recipe homebrew` to read lasting warnings about deprecated packages.

The example `fleet.json` also has two schedules. They start nothing on a Node until its Agent has both `--allow-apply` and `--allow-scheduled`. If the Hub or a Node was away, a missed schedule runs once when it can, not once per missed time. A schedule covers every Node that its recipe targets, unless it [names its Nodes](docs/tasks.md#name-the-nodes-of-a-schedule). The `apt` example upgrades on a schedule only where the schedule names the Node. Setting `"settings": { "vulnerabilityLookup": true }` on the recipe adds a vulnerability check, which sends the names, source addresses and versions of installed formulae to OSV.dev. See [recipe tasks](docs/tasks.md) for schedules, permissions and outcomes.

## Allow a change that needs root

A recipe can mark steps that need root. A Linux Node with systemd runs them only when root there approved the exact recipe code and the actions, and for a task without a review also the task by name. See [privileged changes](docs/privileged.md) for the setup, the approval and how to withdraw it.

## Approve a device for login

List your devices' public keys and each Node's login accounts in `fleet.json`. Then preview and apply the change from the Hub machine, using an SSH login you already have. See [device access](docs/access.md) for the declaration, the sudo password and what happens when a login breaks.

The same declaration opens a session on a Node by its name, or runs one command there, while the Hub service or the Agent is stopped:

```sh
handspike ssh node-b --state ./hub --fleet ./fleet
handspike ssh node-b --state ./hub --fleet ./fleet -- uptime
```

See [open a session](docs/access.md#open-a-session) for the accounts, the exit status and the session record.

See the [principles](docs/principles.md), [architecture](docs/architecture.md), [glossary](docs/glossary.md) and [test rig](packages/test-rig/README.md).
