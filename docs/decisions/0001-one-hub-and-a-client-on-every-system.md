---
type: adr
title: "ADR-0001 - A fleet has one Hub and a Client on every System"
description: "Each fleet has exactly one Hub service. Every System has a stable identity and runs a Client service that the Hub pushes to, that pulls on a schedule, and that reports its state."
status: proposed
created: 2026-11-24
modified: 2026-11-24
---
# ADR-0001 - A fleet has one Hub and a Client on every System

## Context

Both predecessors delivered configuration by push from a controlling machine. A System that was offline when a change was pushed did not receive it until someone pushed again by hand. One predecessor grew a second controlling machine so that work could continue when the first was unreachable, and the two then had to be reconciled before every delivery.

## Decision

A fleet has exactly one **Hub**: a long-running service on one System. The Hub holds a checkout of the Fleet configuration, the recorded state of every System, the secrets, and the SSH keys that reach every System.

Every System, the Hub's own included, runs a **Client**: a long-running service paired to the Hub. Three flows connect them.

| Flow | Direction | What moves |
|---|---|---|
| Push | Hub to Client | The Hub starts a run on any System that is online. |
| Pull | Client from Hub | On a schedule the Client checks in, sees the configuration it has not applied, and applies it. |
| Report | Client to Hub | The Client reports the changes it made and what it observes. |

Configuration flows down and state flows up. A report updates the recorded state of the System that sent it and never changes the Fleet configuration.

An item a Client observes is recorded whether or not the configuration declares it. It stays unmanaged until the configuration chooses to manage it.

Every System has a stable identity by which the Hub can address it whenever it is online. A tailnet is the first source of that identity. Other sources, such as a recorded address or domain for a cloud machine, can be added later.

No connection between the Hub and a Client is held open. The Hub pushes to a System that is online, and a System that was offline pulls when it next checks in.

The Hub can always reach a System over SSH. This covers first contact with a System that has no Client, and lets an operator act where handspike has no capability yet.

Operators and agents do not run the Hub or the Client directly. They ask the Hub through the CLI ([ADR-0014](0014-the-cli-is-a-remote-control-for-the-hub.md)).

## Considered options

- **Push only.** A System must be awake and reachable whenever its configuration changes, so offline Systems fall behind.
- **Explicit applies only, started from either side.** Nothing converges without a person or agent starting it.
- **Several controlling machines.** Each needs its own checkout and credentials, and a delivery from one that lacks another's commits rolls those commits back.
- **A connection each Client holds open to the Hub.** It lets the Hub act on a System it cannot address. Stable identities make that unnecessary, and a held connection adds reconnection handling to every Client and live state to the Hub.

## Consequences

- The fleet is eventually consistent: an offline System converges when it returns.
- The Hub is an always-on service that other Systems depend on to change. A System keeps running unchanged while the Hub is down.
- A fleet whose Systems have no stable identity the Hub can address converges by pull only.
- Unattended delivery removes the per-apply review both predecessors relied on. [ADR-0002](0002-handspike-acts-only-on-upstream-configuration.md) moves that review to a plan before release.
