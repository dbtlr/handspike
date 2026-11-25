---
type: adr
title: "ADR-0006 - A workspace bootstraps once on the Hub and links on every System"
description: "Creating a workspace is one bootstrap on the Hub. Placing it on a System is a link step that only binds what bootstrap created."
status: proposed
created: 2026-11-24
modified: 2026-11-24
---
# ADR-0006 - A workspace bootstraps once on the Hub and links on every System

## Context

A workspace is a project checkout that can exist on one or more Systems. Creating one involves work done once (the repository, its first files, the records other tools keep about the project) and work done on each System that holds a clone (cloning, trusting its tool configuration, binding the clone to those records). `hq` ran both in one command on one machine, so it could not place a workspace on a second System. In `fleet`, an agent performed the steps by hand each time.

## Decision

A workspace is declared in the Fleet configuration and has two steps.

- **Bootstrap** runs once per workspace, on the Hub. It creates the initial repository and its files from the workspace's chosen options, and it creates the shared records the fleet's integrations need.
- **Link** runs on every System where the workspace is placed, and only links. It binds that System's clone to what bootstrap created and performs the per-System setup each integration needs.

A new workspace bootstraps, then links. An existing repository is cloned, then links.

The fleet declares which integrations it uses. A workspace supplies each integration's settings and can skip optional ones. An integration is an extension ([ADR-0007](0007-extensions-are-packages-on-a-data-contract.md)) with a bootstrap part, a link part, or both.

## Considered options

- **One create-or-link step for everything, run at every placement.** It treats creating the repository like any other step. Bootstrapping files is work done once, and building it as a repeatable step adds complexity for nothing.
- **Letting link create a shared record when it is missing.** Two Systems could create the same record at once, and a System cannot easily tell which identifiers are free.
- **Bootstrapping on the System that asked.** A System can ask for a workspace through the CLI ([ADR-0014](0014-the-cli-is-a-remote-control-for-the-hub.md)), and the Hub still does the bootstrap. Doing it on the asking System would make a Client the author of configuration, which [ADR-0001](0001-one-hub-and-a-client-on-every-system.md) rules out.

## Consequences

- Link is safe to run again.
- An existing repository declared as a workspace may lack the shared records. The Hub creates them when it declares the workspace.
