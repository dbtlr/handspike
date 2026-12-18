---
type: adr
title: "ADR-0012 - Handspike changes Nodes; Heimdall watches them"
description: "Handspike and Heimdall stay two products with one seam. Handspike owns configuration, releases, and installed state; Heimdall owns vitals, health, alerts, and session transcripts."
status: proposed
created: 2026-11-24
modified: 2026-12-17
---
# ADR-0012 - Handspike changes Nodes; Heimdall watches them

## Context

[Heimdall](https://github.com/dbtlr/heimdall) observes a fleet: a Collector on each machine reports vitals, the health of recorded services and jobs, and harness session transcripts to a Hub. Handspike has the same outline: a process on each Node, a central service, pairing, and an offline queue. The provisioner that installs things also had to push a record of each install into the local Collector, so the same facts were kept twice.

## Decision

Handspike and Heimdall are two products with one seam.

- **Handspike changes Nodes.** It owns configuration, releases, and the record of what is installed.
- **Heimdall watches Nodes.** It owns vitals, health, alerts, and session transcripts.

Each Node runs a handspike Agent and a Heimdall Collector, each paired to its own Hub.

Installed facts live once, in the handspike Hub. Heimdall reads them from there.

Heimdall is not a real-time source. Real-time access to a Node, such as tailing a log while troubleshooting, belongs to the handspike Agent.

## Considered options

- **One process per Node, with Heimdall's collecting carried by the handspike Agent.** It is tidier to operate. It pulls a continuous vitals stream and transcript uploads into a tool meant to stay small, and it requires migrating a product that is already deployed.

## Consequences

- A Node runs two long-lived processes with two credentials.
- Merging the Agent and the Collector remains possible. Nothing here is built toward it.

## Changelog
- 2026-12-17: Handspike owns configuration and the record of what is installed; it has no releases, from [ADR-0057](0057-the-hub-applies-the-fleet-configuration-as-it-stands-and-logs-each-change.md).
