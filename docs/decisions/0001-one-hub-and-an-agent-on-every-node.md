---
type: adr
title: "ADR-0001 - A fleet has one Hub and an Agent on every Node"
description: "Each fleet has exactly one Hub service. Every Node has a stable identity and runs an Agent service that the Hub pushes to, that pulls on a schedule, and that reports its state."
status: proposed
created: 2026-11-24
modified: 2026-11-24
---
# ADR-0001 - A fleet has one Hub and an Agent on every Node

## Context

Both predecessors delivered configuration by push from a controlling machine. A Node that was offline when a change was pushed did not receive it until someone pushed again by hand. One predecessor grew a second controlling machine so that work could continue when the first was unreachable, and the two then had to be reconciled before every delivery.

## Decision

A fleet has exactly one **Hub**: a long-running service on one Node. The Hub holds a checkout of the Fleet configuration, the recorded state of every Node, the secrets, and the SSH keys that reach every Node.

Every Node, the Hub's own included, runs a **Agent**: a long-running service paired to the Hub. Three flows connect them.

| Flow | Direction | What moves |
|---|---|---|
| Push | Hub to Agent | The Hub starts a run on any Node that is online. |
| Pull | Agent from Hub | On a schedule the Agent checks in, sees the configuration it has not applied, and applies it. |
| Report | Agent to Hub | The Agent reports the changes it made and what it observes. |

Configuration flows down and state flows up. A report updates the recorded state of the Node that sent it and never changes the Fleet configuration.

An item an Agent observes is recorded whether or not the configuration declares it. It stays unmanaged until the configuration chooses to manage it.

Every Node has a stable identity by which the Hub can address it whenever it is online. A tailnet is the first source of that identity. Other sources, such as a recorded address or domain for a cloud machine, can be added later.

No connection between the Hub and an Agent is held open. The Hub pushes to a Node that is online, and a Node that was offline pulls when it next checks in.

The Hub can always reach a Node over SSH. This covers first contact with a Node that has no Agent, and lets an operator act where handspike has no capability yet.

A place the fleet runs things that cannot run an Agent is not a Node. It is a Satellite, and the Hub acts on it directly ([ADR-0016](0016-a-satellite-has-no-agent-and-the-hub-acts-on-it-directly.md)).

Operators do not run the Hub or the Agent directly. They ask the Hub through the CLI ([ADR-0014](0014-the-cli-is-a-remote-control-for-the-hub.md)).

## Considered options

- **Push only.** A Node must be awake and reachable whenever its configuration changes, so offline Nodes fall behind.
- **Explicit applies only, started from either side.** Nothing converges without an operator starting it.
- **Several controlling machines.** Each needs its own checkout and credentials, and a delivery from one that lacks another's commits rolls those commits back.
- **A connection each Agent holds open to the Hub.** It lets the Hub act on a Node it cannot address. Stable identities make that unnecessary, and a held connection adds reconnection handling to every Agent and live state to the Hub.

## Consequences

- The fleet is eventually consistent: an offline Node converges when it returns.
- The Hub is an always-on service that other Nodes depend on to change. A Node keeps running unchanged while the Hub is down.
- A fleet whose Nodes have no stable identity the Hub can address converges by pull only.
- Unattended delivery removes the per-apply review both predecessors relied on. [ADR-0002](0002-handspike-acts-only-on-upstream-configuration.md) moves that review to a plan before release.
