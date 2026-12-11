---
type: adr
title: "ADR-0026 - Declared workspaces are T3 Code projects on Nodes with its CLI"
description: "On a Node where T3 Code has installed its CLI, handspike adds every declared workspace as a T3 Code project. It never removes, renames, or reconfigures one."
status: superseded
superseded_by: ADR-0047
created: 2026-11-25
modified: 2026-12-11
---
# ADR-0026 - Declared workspaces are T3 Code projects on Nodes with its CLI

## Context

T3 Code is an app that runs harness sessions on a Node. A workspace it does not know as a project has to be added by hand on every Node, including after handspike clones it ([ADR-0022](0022-a-workspace-is-a-declared-clone-whose-mise-config-handspike-trusts.md)). Carried over from `hq`, whose code `apps/handspike` holds.

## Decision

On a Node where the T3 Code app has installed its CLI at `~/.t3/bin/t3`, every declared workspace is a T3 Code project.

- **Capture** records, per workspace, whether it is a project. The CLI has no project list, so capture runs `t3 thread list --project <dir> --json`: exit 0 is a project, "No T3 Code project matches" is not, and anything else, such as a stopped server, is unknown.
- **Plan and apply** add a missing project with `t3 project add <dir> --title <name>`, after cloning when the workspace is new to the Node.
- **Bootstrapping a workspace** adds the project as its last step, after the remote is recorded, so T3 Code reads the repository's identity from `origin` ([ADR-0025](0025-new-workspaces-bootstrap-from-owners-and-copier-templates.md)).
- **Additive only.** Handspike never removes, renames, or reconfigures a T3 Code project, and does not report a project that is not a declared workspace.
- **Opt out** per workspace with `t3: false`. Nothing at the fleet level turns the step on or off: it runs on every Node where the CLI is present.

## Consequences

- The project check matches a path inside a project, so a parent folder registered as a project makes every workspace under it read as one.
- Under [ADR-0006](0006-a-workspace-bootstraps-once-and-links-on-every-node.md) this is the per-Node link part of a T3 Code integration. The copied code builds it into the workspaces provider, not into an extension.

## Gives way to

- [ADR-0006](0006-a-workspace-bootstraps-once-and-links-on-every-node.md) and [ADR-0007](0007-extensions-are-packages-on-a-data-contract.md). ADR-0006's fleet-level declaration of the integrations a fleet uses governs the rebuild, so a Node with the CLI gets T3 Code projects only when the fleet declares that integration, and the integration is an extension.

## Changelog

- 2026-11-26: Addendum. The copied code this record binds moved when the repository split into the Hub, the Agent, and the CLI: the CLI keeps its commands in `apps/handspike`, and the rest is in `packages/engine`.
- 2026-12-11: Superseded by [ADR-0047](0047-the-core-owns-primitives-lanes-and-composition-never-policy.md). Registering a workspace with an outside tool is a recipe, which the fleet declares. The code this record describes behaves as it says until it is removed.
