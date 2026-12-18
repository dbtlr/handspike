---
type: adr
title: "ADR-0004 - Operations are routine unless marked attended"
description: "A released operation applies with nobody watching, whether the Hub pushes it at once or when the Node next checks in, unless its kind or a declaration marks it attended."
status: proposed
created: 2026-11-24
modified: 2026-12-17
---
# ADR-0004 - Operations are routine unless marked attended

## Context

A release approves a plan, and Nodes then apply it without anyone watching ([ADR-0001](0001-one-hub-and-an-agent-on-every-node.md)). Some operations can cut off access to a Node if they fail: a laptop that wakes away from its owner and rewrites its own SSH access has nobody present to recover it.

## Decision

Approving a release covers everything in its plan. Operations are **routine** by default: they apply in any run, including one the Hub pushes on its own when a Node that is behind reports ([ADR-0031](0031-the-hub-plans-and-pushes-runs-of-operations.md)).

An operation kind can be marked **attended**. An attended operation runs only in a run that someone started and follows, whether the Agent or the Hub carries it out: the run the Hub pushes at once when an operator applies, for example, or the run that makes a machine a Node ([ADR-0033](0033-the-hub-makes-a-machine-a-node-over-ssh.md)). It never runs in one the Hub pushes on its own after a Node's report, to finish a change that is owed. Until then it is not carried out, the operations that depend on it wait with it, and the Node stays behind for them ([ADR-0031](0031-the-hub-plans-and-pushes-runs-of-operations.md)).

A declaration can mark a kind of operation, a service, or a whole Node attended. The patterns handspike ships mark changes that can lock a machine out, such as changes to access, the firewall, a tailnet, and SSH ([ADR-0047](0047-the-core-owns-primitives-lanes-and-composition-never-policy.md)). An operation known to need sudo authorization is attended too. Starting a run is insufficient on its own. The operator must supply authorization for that run ([ADR-0050](0050-authorize-sudo-for-one-apply-run.md)).

## Considered options

- **No exception class.** Simpler, and a Node could lock itself out with nobody watching.
- **Attended by default.** Safe, and it gives up the convergence that the Agent exists to provide.

## Changelog

- 2026-12-07: A run someone started is one an operator starts and follows, such as the run pushed at once when an operator applies; a run the Hub pushes on its own after a report carries no attended operation, from [ADR-0031](0031-the-hub-plans-and-pushes-runs-of-operations.md).
- 2026-12-11: Which operations are attended is declared, and handspike's patterns mark the lock-out risks; the core keeps no fixed list of attended kinds, from [ADR-0047](0047-the-core-owns-primitives-lanes-and-composition-never-policy.md).
- 2026-12-13: A declared or discovered need for sudo also holds work in an ordinary operator apply. See [ADR-0050](0050-authorize-sudo-for-one-apply-run.md).
- 2026-12-17: Approving an apply's plan covers everything in it; there are no releases, from [ADR-0057](0057-the-hub-applies-the-fleet-configuration-as-it-stands-and-logs-each-change.md).
