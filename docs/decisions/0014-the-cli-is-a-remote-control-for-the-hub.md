---
type: adr
title: "ADR-0014 - The CLI is a remote control for the Hub"
description: "Handspike is three programs: a Hub service, a Client service, and a CLI. The CLI is paired to the Hub, sends it requests, and does no work itself."
status: proposed
created: 2026-11-25
modified: 2026-11-25
---
# ADR-0014 - The CLI is a remote control for the Hub

## Context

`hq` was one program that did its work in the process the operator ran. That fits one machine. With a Hub that owns the configuration, the state, and the secrets ([ADR-0001](0001-one-hub-and-a-client-on-every-system.md)), a program that works where it is run would either work only on the Hub, or need the configuration and the secrets on every System. Agents work on many Systems and need to ask for things from where they are, such as adding a workspace to the System they are on.

## Decision

Handspike is three programs.

| Program | What it is |
|---|---|
| Hub | A long-running service. It does the work: it changes the configuration, plans, releases, and directs Clients. |
| Client | A long-running service on every System. It makes the changes to its own System and reports. |
| CLI | What an operator or agent runs. It is paired to the Hub, sends requests to the Hub's API, and shows the answers. It does no work itself. |

A request travels one way:

```
Request → CLI → Hub → Client → Action
```

The Hub's own command line exists to run and manage the Hub service. It is not where configuration commands live.

MCP exposes the same requests as the CLI. An agent on any System that has the CLI reaches the Hub through it.

The CLI on the Hub's own System talks to the Hub the same way as the CLI on any other System. There is one path, local or remote.

Acting from a System other than the Hub is a convenience. Fleet-wide work is done by planning and applying the Fleet configuration, from the Hub or from a System granted that ability ([ADR-0015](0015-grants-set-what-a-system-may-ask.md)).

## Considered options

- **One program that does its work where it is run.** It is the smallest thing to install. It cannot act for the fleet from anywhere but the Hub without copying the configuration and the secrets to every System.
- **Commands that run only on the Hub, with other Systems reaching it over MCP alone.** It leaves a person at a terminal on another System with no way to ask.
- **The CLI asks the Client on its own System, which asks the Hub.** It adds a hop and makes the Client a relay for requests it has no part in.

## Consequences

- A fleet of one System still runs three programs.
- Nothing can be changed while the Hub is unreachable. A Client keeps what it has already applied.
- The CLI and the Hub can be at different versions, so the API needs a compatibility rule.
- Every request reaches the Hub with a System's identity, so the Hub can check it against that System's grants and record it.
