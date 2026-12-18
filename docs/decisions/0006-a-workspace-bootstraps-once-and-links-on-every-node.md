---
type: adr
title: "ADR-0006 - A workspace bootstraps once on the Hub and links on every Node"
description: "Creating a workspace is one bootstrap on the Hub. Placing it on a Node is a link step that only binds what bootstrap created."
status: superseded
superseded_by: ADR-0058
created: 2026-11-24
modified: 2026-12-18
---
# ADR-0006 - A workspace bootstraps once on the Hub and links on every Node

## Context

A workspace is a project checkout that can exist on one or more Nodes. Creating one involves work done once (the repository, its first files, the records other tools keep about the project) and work done on each Node that holds a clone (cloning, trusting its tool configuration, binding the clone to those records). `hq` ran both in one command on one machine, so it could not place a workspace on a second Node. In `fleet`, an AI operator performed the steps by hand each time.

## Decision

A workspace is declared in the Fleet configuration and has two steps.

- **Bootstrap** runs once per workspace, on the Hub. It creates the initial repository and its files from the workspace's chosen options, and it creates the shared records the fleet's integrations need.
- **Link** runs on every Node where the workspace is placed, and only links. It binds that Node's clone to what bootstrap created and performs the per-Node setup each integration needs.

A new workspace bootstraps, then links. An existing repository is cloned, then links.

The fleet declares which integrations it uses. A workspace supplies each integration's settings and can skip optional ones. An integration has a bootstrap part, a link part, or both; how one is built is decided when workspaces are planned again.

## Considered options

- **One create-or-link step for everything, run at every placement.** It treats creating the repository like any other step. Bootstrapping files is work done once, and building it as a repeatable step adds complexity for nothing.
- **Letting link create a shared record when it is missing.** Two Nodes could create the same record at once, and a Node cannot easily tell which identifiers are free.
- **Bootstrapping on the Node that asked.** A Node can ask for a workspace through the CLI ([ADR-0014](0014-the-cli-is-a-remote-control-for-the-hub.md)), and the Hub still does the bootstrap. Doing it on the asking Node would make an Agent the author of configuration, which [ADR-0001](0001-one-hub-and-an-agent-on-every-node.md) rules out.

## Consequences

- Link is safe to run again.
- An existing repository declared as a workspace may lack the shared records. The Hub creates them when it declares the workspace.

## Changelog
- 2026-12-11: Workspaces are planned again on the core of [ADR-0047](0047-the-core-owns-primitives-lanes-and-composition-never-policy.md): a workspace's bootstrap and link become a recipe, a pattern, or a lane, decided when that work is reached. Until then this record describes the intent, not a built flow. An integration is no longer an extension.
- 2026-12-17: Applying writes no declaration into the Fleet configuration, so how a workspace's shared records are created is settled when workspaces are planned again, from [ADR-0057](0057-the-hub-applies-the-fleet-configuration-as-it-stands-and-logs-each-change.md).
- 2026-12-18: Superseded by [ADR-0058](0058-the-operator-bootstraps-a-workspace-and-a-repeated-recipe-places-it.md). The operator bootstraps a workspace with its own tools and declares it, and a fleet recipe repeated for each workspace places it on a Node. The split between work done once and work done on each Node stands.
