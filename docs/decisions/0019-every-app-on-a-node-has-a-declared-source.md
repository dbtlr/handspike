---
type: adr
title: "ADR-0019 - Every app on a Node has a declared source, and some belong to another party"
description: "Every macOS app on a Node is declared under a source. Apps that another party installs and updates are recorded and never touched."
status: superseded
superseded_by: ADR-0047
created: 2026-11-25
modified: 2026-12-11
---
# ADR-0019 - Every app on a Node has a declared source, and some belong to another party

## Context

A complete inventory of a Node's apps needs every app accounted for. An app that handspike must never touch, such as one installed by an organization's device management, has to be distinguishable from one nobody has decided about yet. Carried over from `hq`, whose code `apps/handspike` holds.

## Decision

The `apps` declaration sorts every macOS app into a source. An app is meant to be declared under one source, but nothing checks that: when an app is declared under several, the first that matches in the order of the table below decides what handspike does. A cask and an `external` entry for the same app installs the cask, with `--adopt` when the app is already there.

| Source | Meaning | What handspike does |
|---|---|---|
| `casks` | Installed with Homebrew, declared as `{ name, cask }` | Installs it. Takes over a copy installed by hand or from the App Store with `brew install --cask --adopt`. |
| `appStore` | Installed from the Mac App Store, matched by bundle identifier | Reports it in the plan when it is missing. |
| `manual` | Installed by hand on purpose, with no cask | Records it. |
| `system` | Ships with macOS | Records it. |
| `external` | Installed and updated by another party, named in `managedBy` | Records it as declared. Never installs, updates, or removes it. |

An app on a Node that matches none of these is unmanaged in the plan until it is declared.

A cask is preferred over a manual install. An app that updates itself keeps doing so under Homebrew, because its cask is marked `auto_updates`.

`external` covers software an organization manages on the Node and helpers that other tools install.

## Consequences

- The plan lists every undeclared app, so declaring the inventory is the way to quiet it.
- The copied code does not install App Store apps; a missing one appears in the plan with no operation.

## Gives way to

- [ADR-0005](0005-tags-are-the-only-grouping.md). The copied code composes `apps` across `base`, `os-<os>`, `role-<role>`, and `host-<host>` layers. The rebuild composes it across the fleet, operating-system, tag, and Node scopes.

## Changelog

- 2026-11-26: Addendum. The copied code this record binds moved when the repository split into the Hub, the Agent, and the CLI: the CLI keeps its commands in `apps/handspike`, and the rest is in `packages/engine`.
- 2026-12-11: Superseded by [ADR-0047](0047-the-core-owns-primitives-lanes-and-composition-never-policy.md). Where an app comes from is declared through the package lane and recipes; the core fixes no set of sources. The code this record describes behaves as it says until it is removed.
