---
type: adr
title: "ADR-0022 - A workspace on a Node is a declared clone whose mise config handspike trusts"
description: "Handspike clones each workspace declared for a Node, trusts and installs its mise config, and never switches, pulls, or rewrites an existing clone."
status: superseded
superseded_by: ADR-0047
created: 2026-11-25
modified: 2026-12-11
---
# ADR-0022 - A workspace on a Node is a declared clone whose mise config handspike trusts

## Context

A workspace placed on a Node needs a clone and its tools before anyone can work in it. An existing clone is someone's working copy, and handspike must not disturb it. Carried over from `hq`, whose code `apps/handspike` holds. [ADR-0006](0006-a-workspace-bootstraps-once-and-links-on-every-node.md) governs how a workspace is bootstrapped and placed; this record states what placing one does on a Node: the clone, which precedes the link, and the mise setup, which is part of the link.

## Decision

The `workspaces` declaration names a root folder and the workspaces under it:

```yaml
root: ~/workspaces
repos:
  - name: api
    remote: git@github.com:example/api.git
    branch: main        # optional; used only when cloning
    trust: true         # default; false leaves its mise config untrusted
  - { name: notes, remote: null }   # recorded, never cloned
```

- **Clone.** A declared workspace that is not on the Node is cloned. Then, when it has a `mise.toml`, `.mise.toml`, or `.tool-versions` and `trust` is set, handspike runs `mise trust` and `mise install` in it.
- **Keep set up.** For an existing workspace, capture records whether mise trusts its config and which of its tools are missing. The plan trusts and installs as needed.
- **Hands off.** Handspike never switches an existing clone's branch, rewrites its remote, or pulls. A remote that differs from the declaration is reported, not changed.
- **The workspace's files are the workspace's.** A workspace's mise config, harness folders, and environment templates live in its own repository ([ADR-0017](0017-handspike-drives-native-tools.md)). Handspike does not write them on a Node.
- **Unmanaged clones.** A folder under the root that is not declared is reported as unmanaged.

Trust is the default because declaring a workspace for a Node is the decision to use it there, and an untrusted mise config silently skips the workspace's tool versions. Trust also lets that config set environment variables and run hooks and tasks, so `trust: false` remains for a repository that should not.

## Consequences

- Link is safe to run again, as [ADR-0006](0006-a-workspace-bootstraps-once-and-links-on-every-node.md) requires: every step checks what is already in place.
- A workspace whose remote is `null` stays on the Node it was made on until a remote is recorded.

## Gives way to

- [ADR-0006](0006-a-workspace-bootstraps-once-and-links-on-every-node.md), for where and when a workspace is placed and linked.

## Changelog

- 2026-11-26: Addendum. The copied code this record binds moved when the repository split into the Hub, the Agent, and the CLI: the CLI keeps its commands in `apps/handspike`, and the rest is in `packages/engine`.
- 2026-12-11: Superseded by [ADR-0047](0047-the-core-owns-primitives-lanes-and-composition-never-policy.md). A workspace clone, its mise trust, and its tools are a recipe or a pattern, not a built-in flow. The code this record describes behaves as it says until it is removed.
