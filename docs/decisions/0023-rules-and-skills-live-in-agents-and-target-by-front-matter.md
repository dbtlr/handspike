---
type: adr
title: "ADR-0023 - Harness rules and skills live in one agents/ folder and target by front matter"
description: "In the copied code, harness rules and skills written in the Fleet configuration live in agents/ at its root. Rules compile into each harness's instructions file; skills install into each harness's skills folder; front matter limits where each applies."
status: superseded
superseded_by: ADR-0047
created: 2026-11-25
modified: 2026-12-11
---
# ADR-0023 - Harness rules and skills live in one agents/ folder and target by front matter

## Context

The rules and skills a fleet writes for its harnesses are one body of writing that applies across the fleet with small exceptions: a rule for one harness, a skill for the Nodes that run harnesses unattended. Splitting them across per-scope folders would cut one document into fragments and hide the compiled result. Carried over from `hq`, whose code `apps/handspike` holds.

## Decision

Harness rules and skills written in the Fleet configuration live in one folder at its root, named `agents/` in the copied code:

```
agents/
├─ rules/NN-name.md        # compiled, in order, into each harness's instructions file
└─ skills/<name>/SKILL.md  # installed into each harness's skills folder
```

**Targets.** A rule or skill limits where it applies with a `targets` block in its front matter. Each key narrows; a key's values are alternatives; no block means every Node and every harness.

```yaml
---
targets:
  harnesses: [claude]        # handspike's harness names; each harness's skills CLI name also works
  os: [darwin]
  tags: [unattended]
order: 10                    # rules only, required
---
```

**Rules.** For each harness a Node lists, the rules that target it are sorted by `order`, with the file name breaking ties, stripped of front matter, and joined a blank line apart into the harness's instructions file, which handspike then owns whole ([ADR-0018](0018-each-harness-is-one-provider.md)). When no rule applies, handspike does not own that file.

**Skills.** Each skill that targets a harness is copied whole into that harness's skills folder, with the `targets` block removed from `SKILL.md`. A skill's `name`, when given, matches its folder. A skill written here replaces an outside skill of the same name ([ADR-0021](0021-outside-skills-are-installed-with-the-skills-cli.md)), and handspike removes one it installed once nothing here gives it to that harness ([ADR-0027](0027-handspike-marks-the-skills-it-installs-and-removes-them-once-undeclared.md)).

**One place, in the copied code.** Harness rules and skills are not declared anywhere else in the Fleet configuration. Composition rejects the two places `hq` used before: a skill under `harnesses/skills/` and an instructions file such as `harnesses/<name>/CLAUDE.md` or `harnesses/<name>/AGENTS.md` among a scope's declarations.

**Grouping.** Targets select by operating system, tag, and Node. The copied code also accepts a `roles` key and names a Node under `hosts`.

**Names.** The folder name `agents/` is the copied code's.

## Considered options

- **Rules and skills inside each scope's declarations.** One rule would be edited per scope, and the compiled instructions would be hard to see.

## Consequences

- A rule for one Node targets that Node; it is never edited per scope.
- Handspike can list, per harness, which rules and skills a Node gets.

## Gives way to

- [ADR-0005](0005-tags-are-the-only-grouping.md). The single `agents/` folder and the front-matter `targets` describe the copied code. ADR-0005 governs the rebuild: a scope may hold any declaration, skills and rules included, so a rule or skill may also be declared at a scope. The `roles` and `hosts` keys give way to ADR-0005's tags and Node scope.
- [ADR-0013](0013-handspike-holds-only-what-it-wrote-in-shared-files.md). A harness can write its own instructions file, for example when an operator asks it to remember something. The copied code owns that file whole, so such an entry is lost at the next apply. The rebuild holds only what handspike wrote there.
- [ADR-0038](0038-skills-and-rules-target-by-one-block-and-instructions-files-are-owned-whole.md) replaces, for skills and rules, the two statements above about the rebuild. Every skill and rule, outside skills included, is targeted by one `targets` block, with `nodes` in place of `hosts` and no `roles`, and none is declared at a scope. Each harness's instructions file stays owned whole while at least one rule targets that harness.
- [The glossary](../glossary.md)'s Agent, which names the handspike service on a Node. The `agents/` folder name gives way to it in the rebuild.

## Changelog

- 2026-11-26: Addendum. The copied code this record binds moved when the repository split into the Hub, the Agent, and the CLI: the CLI keeps its commands in `apps/handspike`, and the rest is in `packages/engine`.
- 2026-11-30: Added the `Gives way to` entry for [ADR-0038](0038-skills-and-rules-target-by-one-block-and-instructions-files-are-owned-whole.md).
- 2026-12-11: Superseded by [ADR-0047](0047-the-core-owns-primitives-lanes-and-composition-never-policy.md). Where harness rules and skills live and how they target Nodes is a recipe's choice, not a built-in layout. The code this record describes behaves as it says until it is removed.
