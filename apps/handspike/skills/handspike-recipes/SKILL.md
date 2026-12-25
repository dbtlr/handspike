---
name: handspike-recipes
description: Use when writing or changing a handspike Fleet configuration, the checkout holding fleet/hosts and layers/, to declare what a Node should have, such as packages, scheduled jobs, dotfiles, settings in a JSON, TOML or YAML file, Bash steps, or projects that combine a checkout with tools and an editor, to write a procedure that does ordered one-time work across Nodes, such as updating a server before its clients, or when a handspike plan refuses or holds a declaration.
---

# Write handspike recipes

A **recipe** says how a Node is set up. It is data in the Fleet configuration, a checkout that the Hub reads each time it plans. Handspike owns the machinery: what applies where, what has drifted, which Node is behind, and catching an offline Node up. The fleet owns the policy: what to install, where, and with which settings. You write the policy. You never write the machinery.

## Choose the declaration

For an additional login or a device’s SSH public key, use the Hub’s separate
`handspike-hub node access` recipe. See `docs/server-access.md` in the
Handspike repository for the JSON format and approval steps. Keep accounts
and SSH trust out of Agent scripts and managed files. The operator provides
the administrator login or handles setup directly where SSH is unavailable.
Use a different public key per device. The default adds keys and preserves
unlisted ones. Revocation is explicit unless the account uses an exact list.

Take the first that fits. Declare the state that should hold, and let handspike work out the change.

1. **A lane** carries one kind of upkeep end to end, with a tested adapter for each tool. The packages lane drives Homebrew on macOS, mise on macOS and Linux, and apt on Debian: [packages](references/packages.md). Use [scheduled jobs](references/jobs.md) for recurring commands on macOS and Debian.
2. **A primitive** is one fact about a file: its content and mode, a symbolic link, an absence, or one key in a JSON, TOML or YAML file. See [files and links](references/files.md) and [keys](references/keys.md). For `~/.zshrc`, `~/.bashrc`, `~/.profile` or `~/.gitconfig`, which other programs also write, start from [shell startup files and Git settings](references/shell-and-git.md). It also shows how several scopes build one file. For the settings, MCP servers and plugins of Claude Code, Codex and other agent harnesses, start from [the harness example](references/harnesses.md). For their skills, and for instructions files such as `CLAUDE.md` and `AGENTS.md`, start from [the agent skills example](references/agent-skills.md).
3. **A script step** is a Bash `check` and `apply`, with an optional `down`. It covers what no lane or primitive does: [script steps](references/scripts.md). To place the same steps once for each of several things, [repeat them for each entry](references/scripts.md#repeat-steps-for-each-entry).

To set up something with several parts, such as a project with a checkout, a toolchain and an editor registration, or to make one declaration wait for another, name the parts and combine them in [named recipes](references/recipes.md). What a project or workspace holds is the fleet's choice, and each can hold different parts. When every project gets the same Git, mise and optional T3 Code steps, start from [the workspace example](references/workspaces.md).

Keep each recipe small. A step that grows into a long Bash program, or that tracks versions, schedules or releases on its own, is invented machinery: the missing lane belongs in handspike. Write the smallest step that holds the state today, and tell the operator which lane it stands in for.

For work that happens once per occasion and in order, such as updating a server and then its clients, write [a procedure](references/procedures.md). When an edit to the declarations themselves must reach one Node before another, list them in [its rollout stages](references/procedures.md#roll-out-declarations-in-order). The order between Nodes exists nowhere else: a declaration never waits for another Node on its own.

Handspike has no lane yet for services, backups or secrets. Use a script step for a stateful need from that list, a procedure for one that an operator starts, and tell the operator about anything secret.

## Lay out the checkout

```text
fleet/hosts/<node>.yaml        one file per Node
fleet/procedures/<name>.yaml   one file per procedure
layers/base/                   every Node
layers/os-darwin/              each macOS Node (os-debian for Debian)
layers/tag-<tag>/              each Node that lists the tag
layers/host-<node>/            one Node
```

A Node file names the Node and its scopes. `name` must match the file name.

| Field | Values |
| --- | --- |
| `name` | The Node's name: lowercase letters, digits and inner hyphens. |
| `os` | `darwin` or `debian`. |
| `access` | `user` when the managed account is a standard account, or `admin`, the default. It records the account's rights. Whether a step uses sudo comes from the step itself. |
| `packageUpdateInterval` | Positive whole seconds between package checks, daily by default. An operator applies this setting and the [automatic upgrade permissions](references/packages.md). |
| `tags` | Tag names. Each selects `layers/tag-<tag>/`. Order does not matter. |
| `grants` | `[apply]` lets the Node's own CLI apply its plan. Without it, that CLI can still plan and read state. |

A scope folder can hold `files/`, `files.yaml`, `keys.yaml`, `jobs.yaml`, `packages.yaml`, `recipes.yaml`, `repeats.yaml`, `scripts.yaml`, `variables.yaml` and `grants.yaml`. The Hub skips `README.md`, `.gitkeep` and `.DS_Store` and refuses any other file there, and a scope folder that does not exist contributes nothing. Narrower scopes win: base, then the operating system, then the tags, then the Node. Tags are peers, so when two tags set one value differently, settle it at Node scope. [Composition](references/composition.md) covers scopes, tags, variables and grants.

## Mark changes to connectivity

Put `changesNetwork: true` on each script, custom package setup step or
package item whose change affects the route. Keep checks read-only. The Hub also flags
[selected VPN and firewall packages](references/packages.md#declare-packages)
by name. Omit `autoUpdate: true` for any marked or listed item. Keep a way to repair the route
outside Handspike. A private network still requires the encrypted Agent
connection. No particular VPN or SSH login is required for pairing.

For a network change or release, always have the operator review the plan
and supply its digest with `--digest`. Neither `--yes` nor MCP confirmation
supplies it. The Hub checks a new Agent connection and call after a
change, plus a fresh SSH login wherever it manages SSH. For an approved
administrator route, use the Hub's `node plan` and `node apply` with
`--identity-file FILE` on both. Never put an identity in the recipe.

If a check fails, installed jobs continue and automatic upgrades pause.
Repair or revert from outside Handspike, fix the recipe and have the Hub
operator run `handspike-hub node verify-network node-a` with the administrator
identity option when required. Then review the fresh plan, even when empty.
The Hub operator or Node CLI with the apply grant can release by explicitly
approving that digest. Recheck after a reconnect. Never reuse the previous
approval or password.

## Work the loop

The Hub plans from the checkout that `handspike-hub serve --fleet` names. Editing that checkout starts no run on a Node that is up to date. Your edit shows up in the next plan. **A Node that is behind is different**, also when only a change held for sudo is left: its next report sends the routine part of your edit, removals included, with no other apply. So edit a copy of the checkout, plan from the copy, and move the edit over once you have reviewed it.

1. **Declare.** Edit a copy of the checkout.
2. **Check.** `handspike-hub fleet check --fleet <copy>` names what the Hub would refuse, for every Node and procedure of the copy, and exits 65 while it finds any. It needs only the `handspike-hub` program and the copy: no Hub database, no serving Hub and no paired Node. It gives the first refusal of each Node and each procedure, with the file where it knows it, so fix them and check again until it exits 0. Read its warnings too: they name declarations the Hub accepts and the Nodes named do not get as declared, such as an apt item on a Mac. A Node with a refusal shows none until it is fixed. It cannot see what a Node reports, so a plan can still hold work.
3. **Plan.** On the Hub, `handspike-hub node plan <node> --fleet <copy>` shows the plan of your edit for any Node. `handspike plan` on a Node always plans from the serving Hub's checkout, so it shows your edit only after you move it there. A plan lists each change, the operations it would send, the work it holds and why, and what it cannot apply. A declaration the Hub refuses fails the plan, with an error that names the file and the problem. Fix the file and plan again.
4. **Settle every hold.** Move the reviewed edit into the serving Hub's checkout. After you change the package selection, the Hub holds package work until the Agent reports against the new selection. Wait for a check-in and plan again. A hold for sudo, a missing fact, a package manager's write access, a mise file that overrides a declaration, an `apt-mark hold`, an interrupted dpkg or an apt removal that takes other packages names its own reason. apt changes hold for sudo by default, except on a Node with full passwordless sudo.
5. **Apply.** Run `handspike apply --yes` on a Node that has the `apply` grant, or `handspike-hub node apply <node> --yes` on the Hub. Each plans again and pushes the result. To push only the plan you reviewed, pass the digest from that plan with `--digest`. If the plan has changed since, nothing is pushed.
6. **Confirm.** Plan again. A settled Node plans no changes, holds nothing, and has nothing it cannot apply. `handspike state` shows that Node's captures, its runs, drift and installed packages.

The operator sets the Agent’s standing sudo rules. On a Node whose rules let the account run every command as root without a password (full passwordless sudo), elevated steps and apt changes run without a person, in applies and in catch-up. A schedule change still needs an operator's apply, and a job for another account or a network change still needs its approval. For an existing passwordless command, see [the exact permission check](references/scripts.md#check-a-standing-permission) in `scripts.yaml`. Pairing and verification grant no privilege.

A run that needs sudo exits 80 and names the work. Only a person can authorize it: they pipe their password to `apply --sudo-stdin --yes`, once, for that run. Hand that step to the operator. Never ask for the password, and never put it in the checkout.

The installed `references/commands/` holds the reference for `plan`, `apply` and `state`, generated from this version of the CLI.

## A worked example

This Mac has a standard account and a Homebrew installation that account can write to. It keeps `jq` installed, keeps `ripgrep` current, follows Node.js 22.x on apply through mise, and supplies a private `~/.config/tool/config` and a `~/.tmux.conf`. Its own CLI may apply its plan.

`fleet/hosts/node-b.yaml`:
```yaml
name: node-b
os: darwin
access: user
tags: [dev]
grants: [apply]
```

`layers/os-darwin/packages.yaml`:
```yaml
items:
  - {manager: brew, name: jq}
```

`layers/tag-dev/packages.yaml`:
```yaml
items:
  - {manager: brew, name: ripgrep, version: latest}
  - {manager: mise, name: node, version: "22"}
```

`layers/tag-dev/files.yaml`:
```yaml
"~/.config/tool/config": {mode: "0600"}
```

`layers/tag-dev/files/.config/tool/config`:
```text
color = auto
```

`layers/base/files/.tmux.conf`:
```text
set -g mouse on
```

`.tmux.conf` needs no `files.yaml` entry: a file under `files/` is enough, and the Agent keeps the existing mode or writes a new file with 0644. `jq` sits in `os-darwin` because Homebrew items need a macOS Node. A Debian Node that picks up `layers/base/` does not get it. A mise item works on either.

The first plan writes both files and holds the packages until the Agent reports against the new package selection. With no mise on the Mac yet, the plan installs it first. Plan again after its next check-in, then apply. Every later change to the packages holds them the same way. A later edit to `.tmux.conf` in the checkout reaches the Node at its next apply. An edit to `~/.tmux.conf` on the Node shows up as drift.

## Rules that save a refused plan

- **Destinations start with `~/`.** Files, links and keys live under the managed account's home folder.
- **Quote modes.** Write `"0600"`, not `0600`: YAML reads an unquoted number.
- **Removal is a declaration.** Use `state: absent` for explicit removal. Withdrawing a declaration stops handspike checking it and leaves files, links, packages and what script steps made in place. Withdrawing a job plans its removal on the next operator apply. When a key is withdrawn, the Agent removes the value it added if it can still verify it.
- **Keep secrets out.** Supply no password, token or key in the checkout. Choose names for script inputs, such as `TOOL_FILE` rather than `API_TOKEN_FILE`, that do not look like credentials. If they do, the Agent cannot monitor the step.
- **Names stay literal.** `${variable}` works in values, but not in names, destination paths, tags or Bash source.
