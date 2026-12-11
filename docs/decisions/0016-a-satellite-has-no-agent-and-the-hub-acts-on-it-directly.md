---
type: adr
title: "ADR-0016 - A Satellite has no Agent, and the Hub acts on it directly"
description: "A place the fleet runs things that cannot run an Agent is a Satellite, not a Node. The Hub orchestrates a Satellite itself, through whatever the Satellite offers."
status: proposed
created: 2026-11-25
modified: 2026-12-11
---
# ADR-0016 - A Satellite has no Agent, and the Hub acts on it directly

## Context

Every Node runs an Agent ([ADR-0001](0001-one-hub-and-an-agent-on-every-node.md)). Some places a fleet runs things cannot run one. An appliance has an operating system its vendor owns, where installing a service of handspike's is not possible or not wise. A hosted platform, such as one that runs a serverless function, has no machine at all. A fleet still deploys to these places and needs to see what is on them.

## Decision

A **Satellite** is a place the fleet runs things that has no Agent reporting to the Hub. A machine whose Agent has reported to the Hub is a Node; everything else the fleet runs things on is a Satellite.

The difference is whether an Agent has reported to the Hub, not what kind of machine it is. A Satellite is anything that needs direct management. A machine that is a Satellite becomes a Node when the Hub installs an Agent on it and that Agent first reports ([ADR-0033](0033-the-hub-makes-a-machine-a-node-over-ssh.md)).

The Hub orchestrates a Satellite directly, using whatever the Satellite offers: SSH for an appliance, the platform's own CLI or API for a hosted platform. The work runs on the Hub, through declared actions, formulas and recipes run over SSH ([ADR-0032](0032-operations-are-carried-out-by-formulas.md), [ADR-0047](0047-the-core-owns-primitives-lanes-and-composition-never-policy.md)), or a lane that drives the platform's own CLI or API. For a Satellite the request flow of [ADR-0014](0014-the-cli-is-a-remote-control-for-the-hub.md) ends at the Hub:

```
Request → CLI → Hub → Operation
```

A Satellite is declared in the Fleet configuration with an identity. It can carry tags and has its own scope, so a declaration can be placed on it as on a Node ([ADR-0005](0005-tags-are-the-only-grouping.md)).

A Satellite gives up what an Agent provides:

- It does not pull. It changes only when the Hub acts, so the Hub must be able to reach it.
- It does not report. The Hub learns its state by asking, when it acts or on a schedule.
- It sends no requests. It has no CLI and holds no grants.

## Considered options

- **Widening Node to cover anything the fleet runs things on, with the Agent optional.** Every statement about a Node would then need "if it has an Agent". Two terms keep "every Node runs an Agent" true.
- **Giving a hosted service no place at all, and operating it only through actions on the Hub.** A service with no place cannot be targeted by tag or have its state recorded beside the others.

## Consequences

- A Satellite's state is only as fresh as the last time the Hub asked.
- Whatever the Hub needs to reach a Satellite, such as an SSH key or a platform credential, is a secret the Hub holds ([ADR-0009](0009-the-hub-holds-secrets-and-extensions-declare-them.md)).

## Changelog

- 2026-12-02: Formulas run over SSH only on a machine that can run an Agent build, because the Hub's SSH executor runs the Agent's own executor code there. An appliance that cannot run one needs another way for the Hub to act on it ([ADR-0045](0045-the-hubs-ssh-executor-runs-the-local-executor-on-the-far-machine.md)).
- 2026-12-11: There are no extensions or fleet formulas; the Hub acts on a Satellite through declared actions, recipes, formulas over SSH, or a lane, from [ADR-0047](0047-the-core-owns-primitives-lanes-and-composition-never-policy.md).
