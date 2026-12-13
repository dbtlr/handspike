# Handspike

Handspike manages the configuration of a single machine and of a distributed fleet. It is three programs:

- The **Hub** is a service on one Node. It holds the Fleet configuration, the recorded state of every Node, and the secrets.
- An **Agent** is a service on each Node that acts there on the Hub's behalf.
- The **CLI** sends an operator's requests to the Hub and does no work itself.

A change is planned before it becomes the upstream configuration. The Hub pushes it to each Node that is online as a run of operations, and the Node's Agent reports each one as it goes. A Node that is offline is recorded as behind and gets the change when it next checks in.

`docs/decisions/` records the design and `docs/glossary.md` defines its terms.

## Status

Use the [test rig](packages/test-rig/README.md) for development. Handspike is not ready for real Nodes. The Hub can [inspect a machine](docs/machine-inspection.md) before adoption and keep its inventory current afterward. The [Fleet configuration guide](docs/fleet-configuration.md) explains how to declare changes, plan them and apply them through the Hub.

## Development

Install [mise](https://mise.jdx.dev) and activate it in your shell, so that the pinned Bun and Node.js are on your `PATH`. Then:

```sh
mise install     # the pinned Bun and Node.js
bun install      # dependencies and the git hooks
bun run verify   # format check, lint, type check, and tests
```

To build the command-line tool and run it:

```sh
cd apps/handspike
bun run build
./dist/handspike --help
```

`AGENTS.md` lists the other commands, the repository layout, and the rules for changes.
