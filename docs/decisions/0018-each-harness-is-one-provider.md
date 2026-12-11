---
type: adr
title: "ADR-0018 - Each harness is one provider, and skills are harness-neutral"
description: "Each harness is one provider that names its settings file, instructions file, skills folder, CLI, and installer. Every harness-specific path and command lives in that provider, and skills are written once for every harness."
status: superseded
superseded_by: ADR-0047
created: 2026-11-25
modified: 2026-12-11
---
# ADR-0018 - Each harness is one provider, and skills are harness-neutral

## Context

The set of harnesses on a Node keeps growing, and each keeps its settings, instructions, skills, plugins, and MCP servers in its own places and drives them with its own CLI. Carried over from `hq`, whose code `apps/handspike` holds.

## Decision

Each harness is one provider, `harness.<name>`. The copied code calls the harness-specific part of that provider an adapter (`src/harness/adapter.ts`). Adding a harness is adding one adapter to the list handspike knows. The harness's provider answers:

| Concern | What the harness's provider names |
|---|---|
| Settings | The settings file the harness also writes, and its format (JSON or TOML) |
| Instructions | The instructions file handspike compiles for the harness ([ADR-0023](0023-rules-and-skills-live-in-agents-and-target-by-front-matter.md)) |
| Skills | The skills folder handspike installs the Fleet configuration's own skills into |
| Skills CLI | The harness's `--agent` name in the skills CLI ([ADR-0021](0021-outside-skills-are-installed-with-the-skills-cli.md)) |
| Plugins, marketplaces, MCP servers | The harness CLI's arguments for each, or the settings key to write when the CLI cannot do it ([ADR-0017](0017-handspike-drives-native-tools.md)) |
| Installation | A mise tool, or the vendor's installer script ([ADR-0020](0020-tools-and-harnesses-track-their-latest-release.md)) |
| Entries owned by another program | Which entries in its files another program writes. Capture records them with the rest of the file; the plan leaves them out of its list of unmanaged entries. |
| Capture | What the harness has on the Node, in one observation shape shared by every harness |

Code outside a harness's provider does not special-case that harness, and planning and applying treat every harness the same way.

In each scope's declarations, a harness's settings are declared in `harnesses/<name>/settings.yaml`, its marketplaces and plugins in `harnesses/<name>/plugins.yaml`, and its MCP servers in `harnesses/<name>/mcp.yaml`. Only declared settings are set; every other key in the settings file is kept.

A Node lists the harnesses it enables. Handspike installs a listed harness that is missing. A harness found on a Node that does not list it is reported as unmanaged.

A harness whose home folder is not on the Node is captured as absent, not as a failure. A harness counts as installed only when its CLI is on `PATH`. A copy bundled inside another app, such as Codex inside a desktop app, is recorded but does not count, so handspike still installs the CLI.

Skills are harness-neutral. A skill is written once, in the common `SKILL.md` format, and installed into the skills folder of every harness it targets.

## Considered options

- **Per-harness logic in each provider that deals with settings, skills, or plugins.** Adding a harness would touch every one of them.
- **A copy of each skill per harness.** The same text would be maintained several times and drift apart.

## Consequences

- A plugin or marketplace that a harness's provider cannot install is an error in the plan, not a silent skip.

## Gives way to

- [ADR-0013](0013-handspike-holds-only-what-it-wrote-in-shared-files.md), for how handspike holds a value in a harness's settings file and for entries another program writes there. The copied code does not record what it wrote, and it plans a declared entry that another program owns like any other declaration.
- [ADR-0036](0036-outside-skills-and-harness-plugins-come-from-a-pinned-commit.md). The provider's skills CLI name has no use in the rebuild, because no Node runs the skills CLI. A harness's plugins come from a local marketplace that handspike owns, holding each declared harness plugin at its pinned commit.

## Changelog

- 2026-11-26: Addendum. The copied code this record binds moved when the repository split into the Hub, the Agent, and the CLI: the CLI keeps its commands in `apps/handspike`, and the rest is in `packages/engine`. The adapter list this record calls `src/harness/adapter.ts` is `packages/engine/src/harness/adapter.ts`.
- 2026-11-30: Added the `Gives way to` entry for [ADR-0036](0036-outside-skills-and-harness-plugins-come-from-a-pinned-commit.md).
- 2026-12-11: Superseded by [ADR-0047](0047-the-core-owns-primitives-lanes-and-composition-never-policy.md). A harness is set up by a recipe or a pattern, not by one built-in adapter for each harness. The code this record describes behaves as it says until it is removed.
