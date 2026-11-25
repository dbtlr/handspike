---
type: adr
title: "ADR-0012 - Handspike changes Systems; Heimdall watches them"
description: "Handspike and Heimdall stay two products with one seam. Handspike owns configuration, releases, and installed state; Heimdall owns vitals, health, alerts, and session transcripts."
status: proposed
created: 2026-11-24
modified: 2026-11-24
---
# ADR-0012 - Handspike changes Systems; Heimdall watches them

## Context

[Heimdall](https://github.com/dbtlr/heimdall) observes a fleet: a Collector on each machine reports vitals, the health of recorded services and jobs, and agent session transcripts to a Hub. Handspike has the same outline: a process on each System, a central service, pairing, and an offline queue. The provisioner that installs things also had to push a record of each install into the local Collector, so the same facts were kept twice.

## Decision

Handspike and Heimdall are two products with one seam.

- **Handspike changes Systems.** It owns configuration, releases, and the record of what is installed.
- **Heimdall watches Systems.** It owns vitals, health, alerts, and session transcripts.

Each System runs a handspike Client and a Heimdall Collector, each with its own pairing.

Installed facts live once, in the handspike Hub. Heimdall reads them from there.

Heimdall is not a real-time source. Real-time access to a System, such as tailing a log while troubleshooting, belongs to the handspike Client.

## Considered options

- **One process per System, with Heimdall's collecting carried by the handspike Client.** It is tidier to operate. It pulls a continuous vitals stream and transcript uploads into a tool meant to stay small, and it requires migrating a product that is already deployed.

## Consequences

- A System runs two long-lived processes with two credentials.
- Merging the Client and the Collector remains possible. Nothing here is built toward it.
