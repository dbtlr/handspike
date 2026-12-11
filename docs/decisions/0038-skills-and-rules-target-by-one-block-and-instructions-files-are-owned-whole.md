---
type: adr
title: "ADR-0038 - Skills and rules target Nodes and harnesses with one block, and a harness's instructions file is owned whole"
description: "Every skill and rule, written or outside, says which Nodes and harnesses get it with one targets block, and none is placed per scope. Rules compile into each harness's instructions file, which handspike owns whole."
status: superseded
superseded_by: ADR-0047
created: 2026-11-30
modified: 2026-12-11
---

# ADR-0038 - Skills and rules target Nodes and harnesses with one block, and a harness's instructions file is owned whole

## Context

[ADR-0023](0023-rules-and-skills-live-in-agents-and-target-by-front-matter.md) keeps the skills and rules written in the Fleet configuration in one folder at its root, and narrows each with a `targets` block in its front matter. It gives way to [ADR-0005](0005-tags-are-the-only-grouping.md), under which any scope may hold any declaration, skills and rules included. Outside skills now install the way written skills do ([ADR-0036](0036-outside-skills-and-harness-plugins-come-from-a-pinned-commit.md)), so they need the same way to say where they go.

## Decision

**One targets block.** Every skill and every rule says which Nodes and harnesses get it with the same `targets` block:

```yaml
targets:
  harnesses: [claude]   # handspike's harness names only
  os: [darwin]
  tags: [dev]
  nodes: [node-a]
```

Each key narrows, a key's values are alternatives, and a missing key means all. A skill or rule with no block goes to every harness on every Node.

**Where the block lives.** A skill or rule written in the Fleet configuration carries the block in its front matter, and handspike removes it from the copy it installs. An outside skill carries it on its declaration ([ADR-0036](0036-outside-skills-and-harness-plugins-come-from-a-pinned-commit.md)), and outside skill declarations live in one file beside the written skills and rules.

**Skills and rules are not placed per scope.** A skill or rule is one document, and its targets say where it goes. It is never declared in a scope's declarations. This is the one exception to ADR-0005's rule that each scope can hold any kind of declaration. Tags are still the only grouping, because targets select by the same tags, operating system, and Node.

**Rules compile into an instructions file handspike owns.** For each harness a Node lists, the rules that target it are sorted by their `order`, with the file name breaking ties, and joined into that harness's global instructions file. Handspike owns that file whole. This is an exception to [ADR-0013](0013-handspike-holds-only-what-it-wrote-in-shared-files.md): an entry the harness or a person writes into the file is replaced at the next apply. The file is backed up before it is replaced. When no rule targets a harness, handspike does not own its instructions file. A file handspike owned until the last rule for that harness was withdrawn is backed up and removed, so the harness stops loading the withdrawn rules ([ADR-0013](0013-handspike-holds-only-what-it-wrote-in-shared-files.md): removing a declaration removes what handspike wrote for it).

## Considered options

- **Declaring skills and rules at scopes, with only a `harnesses` field on the item.** Where a skill goes would be spread over the scopes' files.
- **Targets as a default that any scope may add to or remove from.** There would be two places to look to learn why a Node has a skill.
- **One marked section of the instructions file, leaving the rest to the harness.**
- **A compiled file of handspike's own, imported from one marked line of the instructions file.** Not every harness can import a file: Codex cannot.

## Consequences

- The `roles` and `hosts` keys of ADR-0023 are gone. A rule or skill for one Node names it under `nodes`. A harness is named only by handspike's name for it, not by its skills CLI name.
- Handspike can list, for each Node and harness, the skills and rules it gets, from one folder.

## Changelog

- 2026-12-11: Superseded by [ADR-0047](0047-the-core-owns-primitives-lanes-and-composition-never-policy.md). How skills and rules target Nodes and harnesses is a recipe's choice; tags and scopes select where any declaration applies. The code this record describes behaves as it says until it is removed.
