---
type: adr
title: "ADR-0014 - The CLI is a remote control for the Hub"
description: "Handspike is three programs: a Hub service, an Agent service, and a CLI. The CLI is paired to the Hub, sends it requests, and does no work itself."
status: proposed
created: 2026-11-25
modified: 2026-12-18
---
# ADR-0014 - The CLI is a remote control for the Hub

## Context

`hq` was one program that did its work in the process the operator ran. That fits one machine. With a Hub that owns the configuration, the state, and the secrets ([ADR-0001](0001-one-hub-and-an-agent-on-every-node.md)), a program that works where it is run would either work only on the Hub, or need the configuration and the secrets on every Node. Operators work on many Nodes and need to ask for things from where they are, such as adding a workspace to the Node they are on.

## Decision

Handspike is three programs.

| Program | What it is |
|---|---|
| Hub | A long-running service. It does the work: it changes the configuration, plans, releases, and directs Agents. |
| Agent | A long-running service on every Node. It makes the changes to its own Node and reports. |
| CLI | What an operator runs. It is paired to the Hub, with a credential the Hub writes when it pairs the Node's Agent ([ADR-0010](0010-the-hub-pairs-an-agent-over-ssh.md)). It sends requests to the Hub's API and shows the answers. It does no work itself. |

A request travels one way:

```
Request → CLI → Hub → Agent → Operation
```

An operation on SSH access, or part of locking a new Node down, is carried out by the Hub itself over SSH, so its flow ends at the Hub ([ADR-0031](0031-the-hub-plans-and-pushes-runs-of-operations.md)). For a Satellite, which has no Agent, the Hub takes the action itself ([ADR-0016](0016-a-satellite-has-no-agent-and-the-hub-acts-on-it-directly.md)).

The Hub's own command line exists to run and manage the Hub service. It is not where configuration commands live.

MCP exposes the same requests as the CLI. An AI operator on any Node that has the CLI reaches the Hub through it.

The CLI on the Hub's own Node talks to the Hub the same way as the CLI on any other Node. There is one path, local or remote.

Acting from a Node other than the Hub is a convenience. Fleet-wide work is done by planning and applying the Fleet configuration, from the Hub or from a Node granted that ability ([ADR-0015](0015-grants-set-what-a-node-may-ask.md)).

## Considered options

- **One program that does its work where it is run.** It is the smallest thing to install. It cannot act for the fleet from anywhere but the Hub without copying the configuration and the secrets to every Node.
- **Commands that run only on the Hub, with other Nodes reaching it over MCP alone.** It leaves a person at a terminal on another Node with no way to ask.
- **The CLI asks the Agent on its own Node, which asks the Hub.** It adds a hop and makes the Agent a relay for requests it has no part in.

## Consequences

- A fleet of one Node still runs three programs.
- Nothing can be changed while the Hub is unreachable. An Agent keeps what it has already applied.
- The CLI and the Hub can be at different versions, so the API needs a compatibility rule. [ADR-0040](0040-the-hub-brings-every-agent-and-cli-to-its-version.md) sets it: the Hub accepts a CLI up to two minor versions older than itself and refuses a newer one.
- Every request reaches the Hub with a Node's identity, so the Hub can check it against that Node's grants and record it.

## Changelog

- 2026-11-30: The compatibility rule this record called for is [ADR-0040](0040-the-hub-brings-every-agent-and-cli-to-its-version.md).
- 2026-12-01: Pairing and revoking a Node are commands of the Hub's own command line until a request carries them, since they manage whom the Hub service trusts ([ADR-0042](0042-bearer-credentials-and-the-hub-pairs-and-revokes-a-node.md)).
- 2026-12-07: Planning and applying to a Node are commands of the Hub's own command line, `node plan` and `node apply`, until a request carries them. An operator must be able to start an apply before the CLI's request exists, and the commands call the function of the Hub that the request will call, so the work stays the Hub's ([ADR-0031](0031-the-hub-plans-and-pushes-runs-of-operations.md)).
- 2026-12-08: The CLI's `plan`, `apply`, and `state` are requests to the Hub ([ADR-0046](0046-a-cli-request-acts-on-its-own-node-and-apply-pushes-the-plan-it-showed.md)). The Hub's `node plan` and `node apply` stay beside them, for an operator on the Hub's machine, who can apply to any Node, and call the same functions of the Hub.
- 2026-12-17: The Hub plans and directs Agents. Applying writes no Fleet configuration, and the Hub releases nothing, from [ADR-0057](0057-the-hub-applies-the-fleet-configuration-as-it-stands-and-logs-each-change.md).
- 2026-12-18: No request adds a workspace to the Node it is sent from. The operator bootstraps a workspace and declares it in the Fleet configuration, and the Hub places it, from [ADR-0058](0058-the-operator-bootstraps-a-workspace-and-a-repeated-recipe-places-it.md).
