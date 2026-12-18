---
type: adr
title: "ADR-0003 - Observed state and history live in the Hub's database, not in git"
description: "The repository holds settled configuration. Observed state, the release log, and the state-shift log live in a database on the Hub."
status: proposed
created: 2026-11-24
modified: 2026-12-17
---
# ADR-0003 - Observed state and history live in the Hub's database, not in git

## Context

`hq` committed each machine's captured state to its repository. That made the repository answer "what is on this machine?" offline, and it mixed machine-written snapshots into the history of deliberate configuration changes. With several Nodes reporting on a schedule, the snapshots would dominate that history.

## Decision

The repository holds settled configuration: what each Node should look like. Everything observed or historical lives in a SQLite database on the Hub and is not versioned in git.

| Store | Holds | Used for |
|---|---|---|
| Node state | The current observed state of each Node | Calculating drift against the configuration |
| Release log | The exact consequence of every release: what changed, from what, to what | Debugging a problem; rolling back correctly |
| State-shift log | An append-only record of every change to each Node's state | Knowing how each Node's state moved over time |
| Activity audit log | Attempts, outcomes and hold transitions for each Node | Following an apply and independent Agent work across disconnections |

Each Agent keeps its own state-shift log locally and can send it to the Hub at any time. After a lost connection the Agent replays what changed and when.

The Hub appends to the [activity audit log](../activity.md) in the same transaction that records each operation status or independent activity entry. It also records the holds it finds while applying a plan, including a plan that sends nothing. It keeps the original event time beside the Hub's recording time. Each Node's entries read in Hub recording order, including when the Agent replays work from an earlier day.

A hold belongs to one Node, source and subject. Its reason and any known versions distinguish a change from a repeated observation. A clearance names the previous reason. A read-only plan changes nothing. Existing logs and run records survive migration. The audit starts with new decisions and newly received entries.

## Considered options

- **Committing observed state to git.** History, diffing, and backup come free, and every report becomes a commit unrelated to any decision.

## Consequences

- The database needs its own backup. The configuration's git remote does not cover it.
- A plan is only as fresh as the state it was computed from. The Hub keeps no planned run for a Node it cannot reach, and plans from the state the Agent replays when it returns ([ADR-0031](0031-the-hub-plans-and-pushes-runs-of-operations.md)). Each formula also probes and checks the real state before it changes anything ([ADR-0032](0032-operations-are-carried-out-by-formulas.md)).

## Changelog
- 2026-12-02: How the Agent reports and replays its log, how the Hub tells what it holds, and what the Hub records when an Agent's log is restored or started again are settled in [ADR-0043](0043-the-agent-reports-its-state-shift-log-and-the-hub-answers-with-what-it-holds.md).
- 2026-12-15: Added the activity audit log and the order in which the Hub reads it.
- 2026-12-17: The Fleet configuration folder, not a repository, holds settled configuration, and git is optional. The release log is replaced by a per-Node change log: the Hub records each change a pushed run's plan showed, with the run, and does not support rolling back. The database needs its own backup whether or not the folder has a git remote, from [ADR-0057](0057-the-hub-applies-the-fleet-configuration-as-it-stands-and-logs-each-change.md).
