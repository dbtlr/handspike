---
type: adr
title: "ADR-0002 - Handspike acts only on upstream configuration, and every change is planned first"
description: "The upstream branch of the Fleet configuration is the released state. A change reaches it only through a route that shows a plan first."
status: proposed
created: 2026-11-24
modified: 2026-11-24
---
# ADR-0002 - Handspike acts only on upstream configuration, and every change is planned first

## Context

Clients converge without anyone watching ([ADR-0001](0001-one-hub-and-a-client-on-every-system.md)), so whatever the Hub serves spreads to every System. Agents often edit the configuration, and an agent that leaves an edit unfinished must not change any System or confuse the next agent.

## Decision

The Fleet configuration is a git repository and a workspace like any other. Handspike acts only on committed state on the branch it manages from upstream. A release always matches what is upstream.

Every change passes a plan before it is upstream. The plan shows what would change on every System, computed from the Hub's recorded state, so it covers Systems that are offline.

Two routes reach upstream:

| Route | Steps |
|---|---|
| CLI or MCP | A transaction opens a worktree. Changes are made in it. Handspike shows the plan. On confirmation, handspike's commit command commits, pushes upstream, and releases. |
| Pull request | A change is pushed as a pull request. The Hub plans it and reports the plan as a merge gate. Merging releases it. See [ADR-0011](0011-the-hub-polls-for-pull-requests.md). |

The Hub holds a checkout. To apply, it pulls the latest upstream commit, validates it, and applies it. Reachable Systems are pushed at once and the rest pull at their next check-in. Rollback is releasing an earlier state.

Everything is possible from the CLI alone, without the operator knowing what git does underneath.

Free-form text may live in the configuration: commands, scripts, rules, and dotfiles. Nothing reaches a System without passing the plan.

## Considered options

- **Every commit on the managed branch is live with no plan.** An agent that commits at the end of each turn would change the whole fleet unseen.
- **A separate release command that marks a revision.** It adds a second pointer beside the branch. Making the upstream branch the release needs no extra state and lets a pull-request merge release.
- **Agents never edit the configuration; only typed tool commands write it.** Much configuration is free-form content, and writing multi-file content through individual tool calls is clumsy. Isolating each change in its own worktree or branch removes the problem of stray edits at its source.

## Consequences

- Each change lives in its own worktree or branch, so unfinished work never appears in another agent's view.
- The Fleet configuration can be checked out and edited on a System other than the Hub.
- Planning can run code from a change, so the Hub plans only changes from sources it trusts.
