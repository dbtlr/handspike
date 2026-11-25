---
type: adr
title: "ADR-0004 - Operations are routine unless marked attended"
description: "A released operation applies on push or pull with nobody watching, unless its kind or a declaration marks it attended."
status: proposed
created: 2026-11-24
modified: 2026-11-24
---
# ADR-0004 - Operations are routine unless marked attended

## Context

A release approves a plan, and Systems then apply it without anyone watching ([ADR-0001](0001-one-hub-and-a-client-on-every-system.md)). Some operations can cut off access to a System if they fail: a laptop that wakes away from its owner and rewrites its own SSH access has nobody present to recover it.

## Decision

Approving a release covers everything in its plan. Operations are **routine** by default: they apply on push or on pull.

An operation kind can be marked **attended**. An attended operation runs only in a push that someone started, never in a pull. Until then it waits on the Hub as pending.

Attended is for lock-out risk: changes to access, firewall, SSH, and privilege. A declaration can also mark a service or a whole System attended.

## Considered options

- **No exception class.** Simpler, and a System could lock itself out with nobody watching.
- **Attended by default.** Safe, and it gives up the convergence that the Client exists to provide.
