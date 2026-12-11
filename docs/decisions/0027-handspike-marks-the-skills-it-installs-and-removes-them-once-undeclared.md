---
type: adr
title: "ADR-0027 - Handspike marks the skills it installs and removes them once undeclared"
description: "Handspike writes a marker file into each skill folder it installs from agents/skills, and removes a marked folder once no skill there applies to that harness. An unmarked folder is never removed."
status: superseded
superseded_by: ADR-0047
created: 2026-11-25
modified: 2026-12-11
---
# ADR-0027 - Handspike marks the skills it installs and removes them once undeclared

## Context

Deleting a skill from `agents/skills/`, or narrowing its targets so a harness no longer gets it ([ADR-0023](0023-rules-and-skills-live-in-agents-and-target-by-front-matter.md)), would otherwise leave the installed copy in place. The plan would report it as unmanaged, the same as a skill added by hand, because nothing on the Node would say handspike installed it. Carried over from `hq`, whose code `apps/handspike` holds.

## Decision

- **The marker.** Every skill folder handspike installs from `agents/skills/` holds a `.handspike-managed` file. Capture records a folder that holds it as marked, and hashes the folder without it, so the hash still compares with the Fleet configuration's copy.
- **Removal.** A marked folder in a harness's own skills folder that no skill in `agents/skills/` gives that harness is removed. Apply backs the folder up, then deletes it.
- **Unmarked folders stay unmanaged.** A skill folder without the marker, whether added by hand or by another tool, is never removed.
- **Existing copies.** An installed copy that matches its skill but lacks the marker is installed once more, which adds the marker.

The marker travels with the folder. It needs no record on the Node besides the folder itself, so it cannot drift from what is installed, and deleting the folder deletes the claim with it.

## Considered options

- **A list of installed skills kept apart from the folders.** It can disagree with what is on disk, and it is one more piece of state to carry from Node to Hub.

## Consequences

- The marker is a different mechanism from the record of writes that [ADR-0013](0013-handspike-holds-only-what-it-wrote-in-shared-files.md) keeps. Both aim to remove only what handspike wrote, and the marker can be wrong where a record would not: a skill folder copied from one handspike installed carries the marker, so handspike removes the copy once no skill of that name is declared for the harness.

## Gives way to

- [ADR-0013](0013-handspike-holds-only-what-it-wrote-in-shared-files.md). The rebuild records what handspike wrote, and removes a skill folder only when that record says handspike installed it.
- [ADR-0036](0036-outside-skills-and-harness-plugins-come-from-a-pinned-commit.md). In the rebuild, outside skills are installed and recorded the way skills from `agents/skills/` are. A folder handspike wrote is removed once no skill, written or outside, gives that harness, and a folder already where a declared skill goes, matching or not, is backed up and replaced.

## Changelog

- 2026-11-26: Addendum. The copied code this record binds moved when the repository split into the Hub, the Agent, and the CLI: the CLI keeps its commands in `apps/handspike`, and the rest is in `packages/engine`.
- 2026-11-30: Added the `Gives way to` entry for [ADR-0036](0036-outside-skills-and-harness-plugins-come-from-a-pinned-commit.md).
- 2026-12-11: Superseded by [ADR-0047](0047-the-core-owns-primitives-lanes-and-composition-never-policy.md). Skills are installed and removed by a recipe or a lane; the core keeps no skill-specific marker. The code this record describes behaves as it says until it is removed.
