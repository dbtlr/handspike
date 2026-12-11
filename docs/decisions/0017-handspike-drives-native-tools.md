---
type: adr
title: "ADR-0017 - Handspike drives native tools rather than replacing them"
description: "To install or configure something on a Node, handspike produces the native tool's own input and runs that tool. It does not reimplement package, version, or plugin management."
status: superseded
superseded_by: ADR-0047
created: 2026-11-25
modified: 2026-12-11
---
# ADR-0017 - Handspike drives native tools rather than replacing them

## Context

Package managers, version managers, and the CLIs that harnesses ship already handle dependency order, upgrades, and the quirks of each operating system. A Node should also stay usable by hand with those same tools when handspike is not running. Carried over from `hq`, whose code `apps/handspike` holds.

## Decision

A provider produces each native tool's own input and runs that tool. Every operation runs a fixed program with its arguments and no shell, except a vendor's installer script, below.

| Domain | Native input | Native command |
|---|---|---|
| Homebrew formulae and taps | the declared names | `brew tap`, `brew install`, `brew upgrade` |
| macOS apps from Homebrew | the declared casks | `brew install --cask`, with `--adopt` to take over a copy installed by hand ([ADR-0019](0019-every-app-on-a-node-has-a-declared-source.md)) |
| Tool versions | `~/.config/mise/config.toml`, which handspike owns whole once any tool is wanted: declared, a harness that mise installs, or the skills CLI | `mise install`, `mise upgrade` |
| Workspaces | the declared clones | `git clone`, then `mise trust` and `mise install` ([ADR-0022](0022-a-workspace-is-a-declared-clone-whose-mise-config-handspike-trusts.md)) |
| Harness plugins, marketplaces, and MCP servers | the declared entries | the harness's own CLI ([ADR-0018](0018-each-harness-is-one-provider.md)) |
| Skills from outside the Fleet configuration | the declared sources | the skills CLI ([ADR-0021](0021-outside-skills-are-installed-with-the-skills-cli.md)) |
| Global git configuration | the declared keys | `git config --global` ([ADR-0024](0024-config-files-come-from-files-and-git-config-is-set-by-key.md)) |
| New workspaces | the chosen templates and answers | Copier, `gh` ([ADR-0025](0025-new-workspaces-bootstrap-from-owners-and-copier-templates.md)) |

mise is the one tool-version manager on every Node. A workspace's tool versions live in that workspace's own mise configuration, which handspike creates only when it bootstraps the workspace and never writes after that.

A tool that has no package, such as mise itself or a harness with a native installer, is installed with its vendor's installer script, such as `curl -fsSL https://mise.run | sh`. That script is a fixed command handspike owns, and it is the one operation that runs through a shell (`bash -c`).

Bootstrapping a workspace is not an operation: it runs its tools (`git`, `gh`, Copier, `mise`, `t3`) as a sequence of typed steps, each a fixed program with its arguments.

Where a harness's CLI cannot do what a declaration needs, such as removing an MCP server, the harness's provider names the key in its settings file, and handspike writes the entry there instead.

## Considered options

- **A separate dotfiles manager, such as chezmoi, stow, or home-manager.** It adds a second tool with its own model of the same files.
- **Handspike's own package resolution or download logic.** It would rebuild what the native tools already do well, and leave a Node that cannot be managed by hand.

## Consequences

- Handspike is only as capable as the native tool's CLI. A missing capability is worked around by writing the tool's own configuration, not by reimplementing the tool.
- A Node on an operating system with no provider for its package manager has no managed packages. The copied code accepts a list of Debian packages but has no provider that installs them.

## Gives way to

- [ADR-0013](0013-handspike-holds-only-what-it-wrote-in-shared-files.md). mise also writes its global config, for example with `mise use -g`. The copied code owns that file whole, so such an entry is lost at the next apply. The rebuild holds only what handspike wrote there.
- [ADR-0008](0008-new-capability-starts-as-configuration.md). This record names a vendor's installer script as the one operation that runs through a shell. A declared action is also carried out as an operation on a Node, and its declared command may be a shell script. That command comes from the released configuration, not from handspike, so it is a second exception, which the rebuild adds.
- [ADR-0036](0036-outside-skills-and-harness-plugins-come-from-a-pinned-commit.md). This record has outside skills installed by the skills CLI, and harness plugins installed from their declared marketplaces. In the rebuild, the Hub fetches each outside skill and harness plugin at a commit pinned in the Fleet configuration. Outside skills are installed the way written skills are, and no Node runs the skills CLI. Harness plugins are installed by the harness's own CLI from a local marketplace that handspike owns.
- [ADR-0032](0032-operations-are-carried-out-by-formulas.md). This record says bootstrapping a workspace is not an operation but a sequence of typed steps. Under formulas, the steps that change a machine, such as cloning a workspace and trusting its mise config, are operations carried out by formulas, while declaring the workspace in the Fleet configuration stays the Hub's handling of the request ([ADR-0006](0006-a-workspace-bootstraps-once-and-links-on-every-node.md)). The copied code runs bootstrap outside the operation list; the rebuild of workspaces moves those steps into formulas.

## Changelog

- 2026-11-26: Addendum. The copied code this record binds moved when the repository split into the Hub, the Agent, and the CLI: the CLI keeps its commands in `apps/handspike`, and the rest is in `packages/engine`.
- 2026-11-30: Added the `Gives way to` entry for [ADR-0036](0036-outside-skills-and-harness-plugins-come-from-a-pinned-commit.md).
- 2026-12-11: Superseded by [ADR-0047](0047-the-core-owns-primitives-lanes-and-composition-never-policy.md). Driving the native tool stays, as each lane's adapters do; which tool a fleet uses for a domain is the fleet's declaration, not the core's table. The code this record describes behaves as it says until it is removed.
