---
type: adr
title: "ADR-0031 - The Hub plans each change and pushes it to the Agent as a run of operations"
description: "The Hub turns configuration and a Node's recorded state into a run of typed operations with prerequisites. The Agent works the run as a queue and reports each operation's status, with detail, as it changes. A Node the Hub cannot reach is recorded as behind and planned for when it returns."
status: proposed
created: 2026-11-25
modified: 2026-11-25
---
# ADR-0031 - The Hub plans each change and pushes it to the Agent as a run of operations

## Context

The Hub holds the Fleet configuration and the recorded state of every Node ([ADR-0001](0001-one-hub-and-an-agent-on-every-node.md), [ADR-0003](0003-observed-state-and-history-live-in-the-hubs-database.md)). Something has to turn the two into changes on a Node, and an operator or an Orchestrator has to be able to watch those changes happen and see what went wrong. The code copied from `hq` plans and applies in one process on the machine it changes, and reports only a final result.

## Decision

**The Hub plans.** Its planner composes a Node's configuration and compares it with the Node's recorded state. The difference becomes a **run**: a list of typed operations, each naming the formula that carries it out and the inputs that formula needs ([ADR-0032](0032-operations-are-carried-out-by-formulas.md)). A request for a single change, such as adding one workspace, is a run of one operation.

The Agent never sees the Fleet configuration. It receives operations, which state the desired state of one thing each.

**The planner gives each operation its prerequisites.** Linking a workspace, for example, requires that mise is installed.

**The Agent works a run as a queue and reports every change of status.** Each operation is in one of five statuses.

| Status | Meaning |
|---|---|
| pending | The Agent has the operation and has not started it. |
| working | The Agent is carrying it out. |
| completed | The desired state holds, whether the Agent changed anything or found it already true. |
| failed | The Agent could not reach the desired state. |
| skipped | The Agent did not try, because a prerequisite failed or the run stopped. |

Every status can carry detail. Today that is the output of the programs the formula ran and what its probes found. An Agent that is an AI harness could later explain what it did in the same place. The Hub records every status and its detail, so an operator or an Orchestrator can follow a run and spot anything unusual.

**A failure skips only what depends on it.** When an operation fails, the Agent marks every operation that depends on it as skipped, naming the failed one as the reason, and carries on with operations that do not depend on it. Two kinds of operation stop the whole run when they fail, and the rest is reported as skipped:

- an attended operation ([ADR-0004](0004-operations-are-routine-unless-marked-attended.md));
- an operation the planner marks as a **barrier**, such as a step of locking a machine down, after which nothing else should run on a machine in an unknown state.

**No arbitrary commands.** Every operation names a formula. There is no operation that runs a command the Hub was handed. An Orchestrator that needs one reaches in over SSH itself ([ADR-0008](0008-new-capability-starts-as-configuration.md)).

**An offline Node is behind, not queued.** When the Hub cannot reach a Node, it records that the Node is behind and keeps no planned run for it. When the Agent next checks in, it replays what changed while it was away ([ADR-0003](0003-observed-state-and-history-live-in-the-hubs-database.md)). The Hub then plans from that fresh state, pushes the run, and records the Node's new state as each operation completes.

## Considered options

- **The Agent pulls a desired-state version and converges on its own.** The Hub cannot direct a change or see its progress, and a request that is not a configuration change, such as reading state now, has no way to reach the Agent.
- **The Agent plans from configuration.** Every Node would need the Fleet configuration, and the secrets it names, to plan.
- **Queueing the planned run for an offline Node.** It is planned from state that may have moved, and the Agent would learn it is stale only when operations fail.
- **Stopping a run at its first failure.** It is the simplest rule to predict, and one broken tool would hold back every unrelated change.

## Consequences

- Planning needs only the Hub's checkout and its database, so a plan can be shown before anything is sent.
- The planner must know which formulas, at which versions, each Agent holds, and send only operations that Agent can carry out.
- A run's record on the Hub is the answer to "what happened on this Node", step by step.
- The run and status schemas are part of the API between the Hub and the Agent.
