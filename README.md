# ![Handspike — One request, a plan for each machine](docs/handspike.svg)

Ask an AI assistant to update your shell settings across three laptops. One
already has the change. Another has an older `~/.zshrc`. The third is asleep.
What should the assistant do on each one?

**Handspike plans configuration changes for each machine and records what happened.**
You and your AI assistant can inspect the same plan before a change and read
the same record afterward.

> [!WARNING]
> **Early development.** Use Handspike only on disposable virtual machines in
> the [test rig](packages/test-rig/README.md).

## One file, three laptops

Handspike calls each managed machine a **Node**. You can manage a single Node
or share a [Fleet configuration](docs/fleet-configuration.md) across many.

Put your shared shell settings in `layers/base/files/.zshrc`. Saving the file
alone changes nothing on the laptops. The **Hub** compares each Node’s
configuration with its latest report.

To answer your request, an assistant with shell access to the Hub can run
`handspike-hub node plan <node> --fleet <checkout>` once per laptop.
Each plan uses the same Fleet checkout.

- On the first laptop, the file matches. There’s nothing to write.
- On the second, the plan calls for one write. When you apply the plan, the
  **Agent** running on that laptop writes `~/.zshrc` and reports the result.
- For the sleeping laptop, run `handspike-hub node apply node-c`
  on the Hub while it serves. If `node-c` has no Agent connection open for
  calls, the Hub marks that Node as behind.
  When the laptop checks back in, a Hub running with `serve --fleet <checkout>`
  makes a fresh plan from the new report.

## What did the assistant change?

The CLI can act only on the Node named by its credential.
An AI assistant can use `plan`, `apply` and `state` through the Model Context
Protocol (MCP). Given the same configuration and reported state, the Hub
plans the same steps.

On the second laptop, `handspike plan` prints the plan as JSON to standard
output and shows you the proposed write in the terminal.

```text
Operations to send (1):
  write ~/.zshrc
```

In the terminal, `handspike apply` shows the plan and asks before sending
the write. The Node needs the [apply grant](docs/fleet-configuration.md#grant-apply).
To apply only a plan you reviewed earlier, pass its digest with `--digest`.
[Network changes and recovery](docs/network-recovery.md) require an
explicitly reviewed digest, even when releasing a hold with an empty plan.
If the plan has changed, the Hub sends nothing.

Each run leaves a record. Use the run ID from `handspike apply` with
`handspike state --run <id>` to see which operations completed, failed or
were skipped. If someone later edits `~/.zshrc` by hand, the Agent can
report the difference as **drift**. The next person or assistant can check
`handspike state` and the run record to see that the write succeeded and
the file changed afterward.

## Connect or recover a Node

Follow the [operator skill](.agents/skills/handspike-operator/SKILL.md)
to install and pair an Agent, check its first report, apply a recipe and
restore a lost connection. To use it in a harness outside this checkout,
copy the `handspike-operator` folder into the harness’s skills directory.
The [pairing guide](docs/pairing.md) explains each refusal. If an Agent does
not come back from an update, [put a working one back](docs/agent-updates.md).

## Try it on a disposable Node

Follow the [Mac walkthrough](docs/mac-pilot.md) to install Homebrew packages
and dotfiles on a test Node. Change the configuration and plan again to see
which operations the second run needs.

The [Debian server pilot](docs/server-pilot.md) runs a user service with
Node.js and a scheduled backup. It checks recovery when a connection drops
before delivery or after a restart.

To adapt the examples, see how to [inspect a machine](docs/machine-inspection.md),
[manage files and links](docs/files-and-links.md), [choose packages](docs/packages.md) and [schedule jobs](docs/scheduled-jobs.md).
To update a server before its clients, or do other work in order across Nodes,
write [a procedure](docs/procedures.md).
If the operator provides SSH access, the Hub can also
[manage additional accounts and device keys](docs/server-access.md).
Before a Hub holds Nodes you care about, read how to
[keep and recover its store](docs/hub-store.md).

## Development

Install [mise](https://mise.jdx.dev) and activate it in your shell. From the
repository root, install the pinned versions of Bun and Node.js, install
dependencies and run the checks.

```sh
mise install
bun install
bun run verify
```

Build the CLI and check its help.

```sh
cd apps/handspike
bun run build
./dist/handspike --help
```

[AGENTS.md](AGENTS.md) lists the other commands and explains the repository
layout. The [principles](docs/principles.md) explain what belongs in Handspike.
The [architecture](docs/architecture.md) describes the boundaries a change
must preserve. The [glossary](docs/glossary.md) defines Handspike’s terms.
