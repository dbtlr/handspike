---
type: adr
title: "ADR-0013 - Handspike holds only what it wrote in a file another program also writes"
description: "In a settings file or shell startup file that another program also writes, handspike manages only its own entries, records what it wrote, and never asserts that something is absent."
status: proposed
created: 2026-11-24
modified: 2026-12-11
---
# ADR-0013 - Handspike holds only what it wrote in a file another program also writes

## Context

Some files have more than one writer. A harness rewrites its own settings file during normal use. Installers and other tools append lines to shell startup files. `hq` set each declared settings key and left sibling keys alone, which had four gaps: a list was replaced whole, so entries another writer added were lost; every declared key was reset on each apply, so a change made inside the harness was reverted; a key that stopped being declared was never removed, because nothing recorded what had been written; and a rewritten file lost its comments. `hq` owned shell startup files entirely, so a line another tool appended was lost at the next apply.

Agents check in on a schedule, and the Hub then applies what a Node is behind on ([ADR-0001](0001-one-hub-and-an-agent-on-every-node.md)), which would turn each of these into a recurring fight with the other writer.

## Decision

In a file another program also writes, handspike holds only what it wrote.

**Settings files.** Each declared setting states how handspike holds it.

| Hold | Meaning |
|---|---|
| Enforce | Handspike sets the value and resets it when it changes. |
| Default | Handspike sets the value only when it is absent. A later change is kept and reported. |
| Contain | For a list or a map: handspike makes sure its own entries are present and leaves every other entry alone. |

The Agent records what it wrote. For any setting, handspike knows one of three things: it added it, it expects it to have a certain value, or it needs to remove something it added. Removing a declaration removes what handspike wrote for it.

Handspike never asserts that a key does not exist. It removes only what it added.

What another writer puts in the file is observed state: recorded, unmanaged, and available to manage later.

Handspike edits a file in place and keeps its comments and formatting. Where the program that owns a settings file reads a separate layered file of its own, a declaration can name that file for enforced values in place of patching.

**Plain text files, such as shell startup files.** Where a declaration manages part of one, handspike holds one marked section and leaves the rest of the file alone. Which files a fleet manages this way, and what its section holds, are the fleet's declarations ([ADR-0047](0047-the-core-owns-primitives-lanes-and-composition-never-policy.md)).

## Considered options

- **Enforce every declared key.** Simple, and it fights the harness and its user over every key on every scheduled apply.
- **Declaring that a key must be absent.** Handspike cannot tell a key it should remove from one another writer legitimately added, so it would delete other writers' entries.
- **Owning the whole shell startup file.** Exact and predictable, and it deletes whatever another tool appended.

## Consequences

- A value held as a default can differ between Nodes without being drift.
- The record of what handspike wrote is part of a Node's state ([ADR-0003](0003-observed-state-and-history-live-in-the-hubs-database.md)). Losing it means handspike can no longer tell its entries from another writer's.
- Other content in a shell startup file can run before or after handspike's section, so its position matters.
- A harness's global instructions file is the exception: handspike owns it whole while any rule targets that harness, so an entry the harness writes there is replaced at the next apply ([ADR-0038](0038-skills-and-rules-target-by-one-block-and-instructions-files-are-owned-whole.md)).

## Changelog

- 2026-11-30: Added the exception for a harness's instructions file, from [ADR-0038](0038-skills-and-rules-target-by-one-block-and-instructions-files-are-owned-whole.md).
- 2026-12-11: The hold modes stay as the key primitive's. Handspike no longer compiles a Node's shell configuration itself: a marked section in a plain text file is held for whatever a declaration puts there, and a layered settings file is named by the declaration, not checked per harness, from [ADR-0047](0047-the-core-owns-primitives-lanes-and-composition-never-policy.md).
