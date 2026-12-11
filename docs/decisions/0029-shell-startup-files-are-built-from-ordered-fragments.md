---
type: adr
title: "ADR-0029 - Shell startup files are built from ordered fragments"
description: "Each shell startup file handspike owns is built from fragments across every layer, sorted by their NN- prefix and then by layer order, and ends by loading a .local file handspike never reads. A startup file no fragment targets is not owned."
status: superseded
superseded_by: ADR-0047
created: 2026-11-25
modified: 2026-12-11
---
# ADR-0029 - Shell startup files are built from ordered fragments

## Context

A Node's shell setup is mostly shared, with a few lines that differ by operating system, purpose, or Node. The order of those lines matters: a tool's path has to be set before something uses it. Carried over from `hq`, whose code `apps/handspike` holds.

## Decision

Each layer's declarations can hold shell fragments under `shell/<folder>/NN-name`. A startup file is built from two folders:

| Startup file | Fragment folders |
|---|---|
| `~/.zprofile` | `profile`, `zprofile` |
| `~/.zshrc` | `rc`, `zshrc` |
| `~/.bash_profile` | `profile`, `bash_profile` |
| `~/.bashrc` | `rc`, `bashrc` |

- **Order.** Every fragment from every layer that targets a startup file is included, sorted by file name, so by its `NN-` prefix, and then by layer order.
- **Replacement.** A later layer's fragment at the same path, such as `shell/zshrc/50-mise.zsh`, replaces an earlier layer's.
- **Ownership.** A startup file that a fragment targets is owned whole and rendered with a header, each fragment under a comment naming its layer and path. Apply checks its syntax with `zsh` or `bash` before writing it. A startup file that no fragment targets is not owned, and the plan reports an existing one as unmanaged.
- **Local lines.** Each rendered file ends by loading its `.local` twin, such as `~/.zshrc.local`, when it exists. Handspike never writes that file or records its content; capture records only whether it exists.

## Considered options

- **A managed block inside a hand-edited startup file.** `hq` ruled it out in favour of owning the file whole.

## Gives way to

- [ADR-0005](0005-tags-are-the-only-grouping.md). Fragments come from the copied code's `base`, `os-<os>`, `role-<role>`, and `host-<host>` layers; the rebuild takes them from the fleet, operating-system, tag, and Node scopes.
- [ADR-0013](0013-handspike-holds-only-what-it-wrote-in-shared-files.md). The copied code owns each startup file whole, so a line another tool appends is lost at the next apply. The rebuild compiles the fragments into a file of handspike's own and holds only a marked section in each startup file.

## Changelog

- 2026-11-26: Addendum. The copied code this record binds moved when the repository split into the Hub, the Agent, and the CLI: the CLI keeps its commands in `apps/handspike`, and the rest is in `packages/engine`.
- 2026-12-11: Superseded by [ADR-0047](0047-the-core-owns-primitives-lanes-and-composition-never-policy.md). Shell startup files are files and keys the fleet declares, or a pattern; the core fixes no shells and no fragment layout. The code this record describes behaves as it says until it is removed.
