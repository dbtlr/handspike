---
type: adr
title: "ADR-0003 - Observed state and history live in the Hub's database, not in git"
description: "The repository holds settled configuration. Observed state, the release log, and the state-shift log live in a database on the Hub."
status: proposed
created: 2026-11-24
modified: 2026-11-24
---
# ADR-0003 - Observed state and history live in the Hub's database, not in git

## Context

`hq` committed each machine's captured state to its repository. That made the repository answer "what is on this machine?" offline, and it mixed machine-written snapshots into the history of deliberate configuration changes. With several Systems reporting on a schedule, the snapshots would dominate that history.

## Decision

The repository holds settled configuration: what each System should look like. Everything observed or historical lives in a SQLite database on the Hub and is not versioned in git.

| Store | Holds | Used for |
|---|---|---|
| System state | The current observed state of each System | Calculating drift against the configuration |
| Release log | The exact consequence of every release: what changed, from what, to what | Debugging a problem; rolling back correctly |
| State-shift log | An append-only record of every change to each System's state | Knowing how each System's state moved over time |

Each Client keeps its own state-shift log locally and can push it to the Hub at any time. After a lost connection the Client replays what changed and when.

## Considered options

- **Committing observed state to git.** History, diffing, and backup come free, and every report becomes a commit unrelated to any decision.

## Consequences

- The database needs its own backup. The configuration's git remote does not cover it.
- A plan for an offline System is computed from its last reported state and can be stale. The Client plans again against its real state when it applies.
