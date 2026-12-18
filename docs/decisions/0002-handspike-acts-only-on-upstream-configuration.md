---
type: adr
title: "ADR-0002 - Handspike acts only on upstream configuration, and every change is planned first"
description: "The upstream branch of the Fleet configuration is the released state. A change reaches it only through a route that shows a plan first."
status: superseded
superseded_by: ADR-0057
created: 2026-11-24
modified: 2026-12-17
---
# ADR-0002 - Handspike acts only on upstream configuration, and every change is planned first

## Context

Agents converge without anyone watching ([ADR-0001](0001-one-hub-and-an-agent-on-every-node.md)), so whatever the Hub serves spreads to every Node. Operators, many of them AI, often edit the configuration, and one that leaves an edit unfinished must not change any Node or confuse the next operator.

## Decision

The Fleet configuration is a git repository and a workspace like any other. Handspike acts only on committed state on the branch it manages from upstream. A release always matches what is upstream.

Every change passes a plan before it is upstream. The plan shows what would change on every Node, computed from the Hub's recorded state, so it covers Nodes that are offline.

Two routes reach upstream:

| Route | Steps |
|---|---|
| Request | An operator asks the Hub for a change through the CLI or MCP ([ADR-0014](0014-the-cli-is-a-remote-control-for-the-hub.md)). The request is either a typed one, such as adding a workspace, or a plan of edits made in a checkout of the Fleet configuration. The Hub shows the plan. On confirmation the Hub commits, pushes upstream, and releases. |
| Pull request | A change is pushed as a pull request. The Hub plans it and reports the plan as a merge gate. Merging releases it. See [ADR-0011](0011-the-hub-polls-for-pull-requests.md). |

The Hub holds a checkout and prepares each proposed change apart from every other. To apply, it pulls the latest upstream commit, validates it, and applies it. Nodes that are online are pushed at once. The rest are recorded as behind, and the Hub plans and pushes to each when it next checks in ([ADR-0031](0031-the-hub-plans-and-pushes-runs-of-operations.md)). Rollback is releasing an earlier state.

Editing the Fleet configuration is not a separate command. The Fleet configuration is a workspace, and a Node that holds the grant to manage it ([ADR-0015](0015-grants-set-what-a-node-may-ask.md)) has that workspace and asks the Hub to plan and apply its changes.

Everything is possible from the CLI alone, without the operator knowing what git does underneath.

Free-form text may live in the configuration: commands, scripts, rules, and dotfiles. Nothing reaches a Node without passing the plan.

## Considered options

- **Every commit on the managed branch is live with no plan.** An AI operator that commits at the end of each turn would change the whole fleet unseen.
- **A separate release command that marks a revision.** It adds a second pointer beside the branch. Making the upstream branch the release needs no extra state and lets a pull-request merge release.
- **Operators never edit the configuration; only typed tool commands write it.** Much configuration is free-form content, and writing multi-file content through individual tool calls is clumsy. Isolating each change in its own worktree or branch removes the problem of stray edits at its source.

## Consequences

- Each change lives in its own worktree or branch, so unfinished work never appears in another operator's view.
- The Fleet configuration can be checked out and edited on a Node other than the Hub, when that Node holds the grant.
- Planning can run code from a change, so the Hub plans only changes from sources it trusts.

## Changelog

- 2026-11-30: Handspike's own programs are not part of the Fleet configuration. The Hub brings each Node to its own version of them without a plan ([ADR-0040](0040-the-hub-brings-every-agent-and-cli-to-its-version.md)).
- 2026-12-17: Superseded by [ADR-0057](0057-the-hub-applies-the-fleet-configuration-as-it-stands-and-logs-each-change.md). The Fleet configuration is a folder the Hub reads as it stands, git and an upstream are optional, and there is no release step. ADR-0057 restates this record's rule that every change is planned first.
