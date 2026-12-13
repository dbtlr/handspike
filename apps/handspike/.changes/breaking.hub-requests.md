- Change `plan` and `apply` to requests to the Hub for the Node the CLI is paired as: `plan` shows the Hub's plan for this Node with its digest, and `apply` shows the plan, asks, has the Hub push the plan it showed, and follows the run, printing each operation's status until the run ends. Stopping `apply` while it follows stops only the following. `apply` needs the `apply` grant. `plan` needs none.
- Add `apply --digest`, which pushes only the plan with that digest and pushes nothing when the plan changed since.
- Add `state`, which shows what the Hub holds about this Node: its last report, each provider's latest capture, whether it is behind, and its latest runs, or one run with `--run`.
- Add the `mcp` command, which serves `plan`, `apply`, and `state` as tools of an MCP server. As a tool, `apply` without `yes` answers the plan and its digest and pushes nothing, and with `yes` answers as soon as the run is pushed.
- Change the CLI's credential file to always be `~/.local/state/handspike/credential.json`, whatever `XDG_STATE_HOME` says.
- Remove the `--host`, `--only`, `--from-state`, and `--diff` options of `plan` and `apply`.

### Migration

**Affected surface.** Scripts that run `handspike plan` or `handspike apply`, especially with `--host`, `--only`, `--from-state`, or `--diff`, or that read their output; and a Node whose CLI credential file sits under `XDG_STATE_HOME`.

**Why.** The CLI sends requests to the Hub and does no work itself: the Hub plans each Node from its Fleet configuration and the Node's reported state, and pushes the run to the Node's Agent. A CLI acts only on its own Node.

**Before and after.** `--host` and `--only` have no replacement. `apply` acts only on the Node the CLI runs on, and pushes eligible changes across all providers. Work that needs sudo waits for an authorized apply. To push only a plan you have read, take its digest from `plan` and give it to `apply`, which pushes nothing when the plan changed since:

```sh
handspike apply --host node-a --only files --yes
handspike plan
handspike apply --digest <digest> --yes
```

**Steps.**

1. Pair the Node from the Hub, with `handspike-hub node adopt`, or by piping the bundle of `handspike-hub node pair` into the Agent's `pair` on the Node, so the CLI holds its credential file. On the piped route, stop the Agent before `pair` and start it again afterward: a running Agent keeps the hash of the Hub's credential it read when it started.
2. Remove `--host` and `--only` from each script. Check with `plan` first that every change the Hub plans for the Node is one you want, since `apply` can make all eligible changes.
3. Grant `apply` to each Node whose CLI applies, in a matching scope's `grants.yaml` or under `grants` in the Node's file under `fleet/hosts`.
4. Run `plan` and `apply` on the Node itself; to plan or apply another Node, run `handspike-hub node plan` or `node apply` on the Hub's machine.

**Validation.** Run `handspike plan` on the Node and check that it prints the Hub's plan, and `handspike state` that it names the Node.
