---
type: adr
title: "ADR-0024 - Config files come from a files/ folder, and git config is set by key"
description: "A files/ folder in each scope mirrors the home folder: each file is copied whole, or merged as data and written as TOML or JSON. Global git config is set by declared key and keeps every other key."
status: superseded
superseded_by: ADR-0047
created: 2026-11-25
modified: 2026-12-11
---
# ADR-0024 - Config files come from a files/ folder, and git config is set by key

## Context

Nodes need different settings in the same tools, so a plain copy of one set of dotfiles is not enough. Most of a large config file is the same everywhere, and a Node differs in a few keys. Global git config is also written by git and by `gh`. Carried over from `hq`, whose code `apps/handspike` holds.

## Decision

**Config files.** Each scope's declarations can hold a `files/` folder that mirrors the home folder. A file in it is one handspike owns whole, at the same home-relative path: `files/.config/tmux/tmux.conf` becomes `~/.config/tmux/tmux.conf`. A narrower scope's file at the same path replaces a wider one's.

A file named `<name>.toml.yaml` or `<name>.json.yaml` is not copied. It is YAML data that deep-merges across scopes like every other declaration ([ADR-0005](0005-tags-are-the-only-grouping.md)), and handspike writes the merged result to `<name>.toml` or `<name>.json`. A Node can then differ in one key of a large file without a copy of it. A written TOML file starts with a header saying handspike owns it. A copied file is written byte for byte, because handspike does not know its comment syntax.

Declaring the same path both ways is an error. Capture reads only the paths that are declared. A file that stops being declared is left on the Node untouched.

**Git config.** The `gitconfig` declaration lists keys as `section: { name: value }` or `section: { subsection: { name: value } }`. Handspike sets each with `git config --global --replace-all`, backing up `~/.gitconfig` first, and keeps every other key. Undeclared keys are reported as unmanaged, except `credential.*`, which `gh auth setup-git` owns: capture records those keys with the rest, and the plan leaves them out of its list of unmanaged keys.

## Considered options

- **Templating inside copied files.** A file that varies between Nodes is either replaced at a narrower scope or declared as merged data, never written with conditionals.
- **Owning `~/.gitconfig` whole.** git and `gh` write it too, so their entries would be lost at the next apply.

## Consequences

- An ordinary config file stays readable and editable in its tool's own format, and a per-Node difference is only the lines that differ.
- [ADR-0013](0013-handspike-holds-only-what-it-wrote-in-shared-files.md) requires handspike to remove a key it wrote once that key's declaration is removed. The copied code records nothing about the git keys it set, so it cannot.

## Gives way to

- [ADR-0013](0013-handspike-holds-only-what-it-wrote-in-shared-files.md), for every file another program also writes. The copied code owns each file from `files/` whole, so a change the file's own program writes there is lost at the next apply, and it resets each declared git key on every apply. The rebuild holds only what handspike wrote, and removes what it wrote once undeclared.

## Changelog

- 2026-11-26: Addendum. The copied code this record binds moved when the repository split into the Hub, the Agent, and the CLI: the CLI keeps its commands in `apps/handspike`, and the rest is in `packages/engine`.
- 2026-12-11: Superseded by [ADR-0047](0047-the-core-owns-primitives-lanes-and-composition-never-policy.md). A file and a key in a structured file are primitives; the `files/` folder layout and how git config is set are a recipe's choice. The code this record describes behaves as it says until it is removed.
