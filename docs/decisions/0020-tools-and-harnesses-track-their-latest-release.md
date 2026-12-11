---
type: adr
title: "ADR-0020 - Tools and harnesses track their latest release by default"
description: "Global tools and harnesses follow their latest release unless a declaration pins a version for a reason. Listing a harness on a Node is the one switch that installs it and keeps it current."
status: superseded
superseded_by: ADR-0047
created: 2026-11-25
modified: 2026-12-11
---
# ADR-0020 - Tools and harnesses track their latest release by default

## Context

Harnesses and developer tools ship often, and their new releases are wanted as they ship. Pinning trades that for reproducibility, which is the exception, not the rule. Carried over from `hq`, whose code `apps/handspike` holds.

## Decision

A global mise tool is declared at `latest` unless a declaration pins a version for a reason. The plan lists an update for every `latest` tool that mise reports as outdated, and apply runs `mise upgrade` for it.

A harness is kept current as it is released. Its provider says how it is installed ([ADR-0018](0018-each-harness-is-one-provider.md)):

| Installed by | Kept current by |
|---|---|
| A mise tool | Handspike adds the tool at `latest` and upgrades it during apply. |
| The vendor's native installer | The harness's own updater. |

When a Node lists a harness that mise installs, handspike adds that harness's tool to the Node's mise tools without it being declared among them. The Node's list of harnesses is the one switch. In the copied code only the Node's own file lists harnesses; under [ADR-0005](0005-tags-are-the-only-grouping.md) any scope can list them.

Harness tools are exempt from mise's minimum release age, so a harness release is installed the day it ships even when other tools wait.

mise itself is installed with its own installer and updates itself.

## Consequences

- Two Nodes can run different versions of the same tool between applies. A declaration that needs one version everywhere pins it.
- An upgrade under `latest` is covered by the release that declared `latest`, so it needs no release of its own. Rolling back to an earlier release does not restore earlier versions of a `latest` tool.
- The skills CLI is also a `latest` tool ([ADR-0021](0021-outside-skills-are-installed-with-the-skills-cli.md)).

## Gives way to

- [ADR-0002](0002-handspike-acts-only-on-upstream-configuration.md), which requires every change to pass a plan before it reaches a Node. A `latest` upgrade is compatible with it because the release that declared `latest` covers the upgrade. The two part on rollback: under ADR-0002 rolling back is releasing an earlier state, which does not restore an earlier version of a `latest` tool. The rebuild follows ADR-0002 there.
- [ADR-0005](0005-tags-are-the-only-grouping.md), for where harnesses are listed.
- [ADR-0036](0036-outside-skills-and-harness-plugins-come-from-a-pinned-commit.md). The consequence that the skills CLI is a `latest` tool ends in the rebuild, which does not install the skills CLI. [ADR-0037](0037-a-pinned-version-moves-only-through-a-released-change.md) keeps this record's default of following the latest release, and adds that an operator can pin a tool through the Hub. It does not let a request pin a harness.

## Changelog

- 2026-11-26: Addendum. The copied code this record binds moved when the repository split into the Hub, the Agent, and the CLI: the CLI keeps its commands in `apps/handspike`, and the rest is in `packages/engine`.
- 2026-11-30: Added the `Gives way to` entry for [ADR-0036](0036-outside-skills-and-harness-plugins-come-from-a-pinned-commit.md) and [ADR-0037](0037-a-pinned-version-moves-only-through-a-released-change.md).
- 2026-12-11: Superseded by [ADR-0047](0047-the-core-owns-primitives-lanes-and-composition-never-policy.md). Whether a thing follows its latest release or a range is an option of its declaration, with a default; the core fixes no such policy. The code this record describes behaves as it says until it is removed.
