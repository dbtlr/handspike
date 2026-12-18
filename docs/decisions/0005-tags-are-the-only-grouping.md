---
type: adr
title: "ADR-0005 - Tags are the only grouping, and configuration lives at four scopes"
description: "Nodes are grouped by tags alone. Configuration is declared for the fleet, an operating system, a tag, or one Node, and composes from widest to narrowest."
status: proposed
created: 2026-11-24
modified: 2026-12-17
---
# ADR-0005 - Tags are the only grouping, and configuration lives at four scopes

## Context

`hq` grouped machines two ways. A role was a directory of configuration applied in a listed order, and a tag selected the rules and skills given to a harness. `fleet` used tags for everything, with a Node named directly for one-off cases. Two grouping mechanisms force a choice each time something is declared.

## Decision

Tags are the only way to group Nodes. A Node declares its tags.

Configuration lives at four **scopes**: the fleet, an operating system, a tag, and a single Node. Each scope can hold any kind of declaration. A Node's configuration is the composition of its scopes from widest to narrowest: fleet, its operating system, its tags, itself.

| Kind | Rule |
|---|---|
| Lists | union; an entry can be removed by a narrower scope |
| Settings | deep merge; a narrower scope wins |
| Single values | a narrower scope wins |

Two tags that set the same single value differently are a validation error. The Node scope settles it. Validation runs before a change is released, so the conflict is caught when it is introduced.

Handspike can show which scope each composed value came from.

A Satellite carries tags and has its own scope in the same way ([ADR-0016](0016-a-satellite-has-no-agent-and-the-hub-acts-on-it-directly.md)).

## Considered options

- **Roles beside tags.** Roles carry a listed order, so two roles can disagree and the later one wins silently.
- **Templating with conditionals inside configuration files.** A difference between Nodes is expressed as a scope, not as an `if`.

## Consequences

- Managing an item on every Node of a kind means declaring it at that tag's scope.

## Changelog

- 2026-11-30: Added the exception for skills and rules, from [ADR-0038](0038-skills-and-rules-target-by-one-block-and-instructions-files-are-owned-whole.md).
- 2026-12-11: A variable, a value declared once and named from other declarations, substitutes a value and selects nothing, so it is not a conditional; a difference between Nodes is still a scope, from [ADR-0047](0047-the-core-owns-primitives-lanes-and-composition-never-policy.md). Skills and rules are no longer an exception: like any declaration, they sit at a scope.
- 2026-12-17: Validation runs when the Hub composes a Node to plan it, so a conflict is caught at the first plan of a Node it affects, since there is no release step, from [ADR-0057](0057-the-hub-applies-the-fleet-configuration-as-it-stands-and-logs-each-change.md).
