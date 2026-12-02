---
type: adr
title: "ADR-0003 - Observed state and history live in the Hub's database, not in git"
description: "The repository holds settled configuration. Observed state, the release log, and the state-shift log live in a database on the Hub."
status: proposed
created: 2026-11-24
modified: 2026-12-02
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

Each Agent keeps its own state-shift log locally and can send it to the Hub at any time. After a lost connection the Agent replays what changed and when.

## Considered options

- **Committing observed state to git.** History, diffing, and backup come free, and every report becomes a commit unrelated to any decision.

## Consequences

- The database needs its own backup. The configuration's git remote does not cover it.
- A plan is only as fresh as the state it was computed from. The Hub keeps no planned run for a Node it cannot reach, and plans from the state the Agent replays when it returns ([ADR-0031](0031-the-hub-plans-and-pushes-runs-of-operations.md)). Each formula also probes and checks the real state before it changes anything ([ADR-0032](0032-operations-are-carried-out-by-formulas.md)).

## Changelog
- 2026-12-02: How the Agent reports and replays its log, how the Hub tells what it holds, and what the Hub records when an Agent's log is restored or started again are settled in [ADR-0043](0043-the-agent-reports-its-state-shift-log-and-the-hub-answers-with-what-it-holds.md).
