---
type: adr
title: "ADR-0037 - A pinned version moves only through a released change, and the Hub lists outdated pins"
description: "A declaration can pin what it installs, and an operator moves or sets a pin through a request that becomes a change to the Fleet configuration. Whether a thing is pinned, follows a range, or follows its latest release is its declaration's. The Hub lists outdated pins and moves nothing on its own."
status: proposed
created: 2026-11-30
modified: 2026-12-17
---

# ADR-0037 - A pinned version moves only through a released change, and the Hub lists outdated pins

## Context

[ADR-0036](0036-outside-skills-and-harness-plugins-come-from-a-pinned-commit.md) pins every outside skill and harness plugin to a commit. Something has to move that pin when upstream changes. [ADR-0020](0020-tools-and-harnesses-track-their-latest-release.md) has global tools follow their latest release, with a pin written by hand in a declaration as the exception. Under [ADR-0002](0002-handspike-acts-only-on-upstream-configuration.md), every change reaches a Node only once it is planned and released.

## Decision

**Moving a pin is a request.** A declaration can pin what it installs to a version, or to a commit of a source it fetches. An operator asks the Hub, through the CLI, to move one pin or all of them. The Hub resolves each to the newest version or commit its declaration follows and opens a transaction that moves it. Its plan shows what changes. The transaction is released like any other change, and only then does the new commit reach a Node.

**The Hub lists outdated pins.** On a schedule, the Hub checks each pinned thing for a newer version or commit than its pin, and lists each pin that is outdated. It moves nothing on its own.

**Whether a thing is pinned is its declaration's.** Whether a thing follows its latest release, a range, or a pin is an option of its declaration, with a default ([ADR-0047](0047-the-core-owns-primitives-lanes-and-composition-never-policy.md)). An operator can also ask the Hub to pin a thing to a version named in the request. The Hub writes that pin into the Fleet configuration as a transaction, the same pin a declaration could state by hand. Once it is released, the thing is not upgraded automatically. A request to unpin removes the pin.

These requests change the Fleet configuration, so a Node sends them under the grant to manage it ([ADR-0015](0015-grants-set-what-a-node-may-ask.md)).

**A package range is a standing choice within its bounds.** On apply an omitted version installs only when missing, a pin stays fixed and a range or `latest` can advance. Short numeric mise selectors already in the configuration count as ranges. A declaration of `"22"` follows 22.x, `"22.4"` follows 22.4.x and `"22.4.1"` pins one patch. An exact Debian version is a pin. A named Homebrew channel limits `latest` to that item. No package change downgrades an installed version to satisfy a selector. Package observations show the installed versions, known candidate and eligibility or reason for a hold. An inconclusive lookup gives no evidence of currency. This reporting works independently of the proposed transaction requests above.

An applied range or `latest` allows an independent upgrade only with explicit `autoUpdate: true`. Exact pins, including an equality term for purposes of this permission, cannot grant it.

**An apt pin also constrains other package operations.** The Hub holds both declarations when a bare name and its native architecture spelling identify the same package. It excludes both from automatic permission. Each apt install or upgrade carries the other pinned names, including equality constraints. The Agent protects their installed versions in the actual apt transaction. The applied policy keeps the same restrictions for disconnected upgrades. A change to the protected set requires a new approval before the Agent can use it.

## Considered options

- **The Hub opens a pull request for each newer upstream commit, on a schedule.** It depends on the optional pull-request route ([ADR-0011](0011-the-hub-polls-for-pull-requests.md)). It can be added later on top of this record, because a merged pull request is the same released change.
- **Outside skills and harness plugins follow `latest`, as tools do.** An upstream change would run on every Node with no review, and rolling back would not restore an earlier version.
- **Pin every tool, and move each pin by request.** Every upgrade of every tool would become a change made by hand.
- **Tools follow `latest`, and the Hub records the versions it resolved in a lock in the Fleet configuration.** The Hub would write to the Fleet configuration on its own.

## Consequences

- An outside skill or harness plugin stays at its pinned commit until an operator moves the pin. The Hub's list shows which pins are outdated.

## Changelog
- 2026-12-11: Pins are no longer tied to outside skills, harness plugins, and tools: any declaration can pin what it installs, and whether a thing is pinned, follows a range, or follows its latest release is its declaration's, from [ADR-0047](0047-the-core-owns-primitives-lanes-and-composition-never-policy.md).
- 2026-12-15: Distinguish package ranges from pins, and report eligibility independently of drift.
- 2026-12-15: Exclude fixed versions from scheduled upgrades.
- 2026-12-16: Hold native apt name conflicts and protect pins during dependency resolution.
- 2026-12-17: The Hub writes no pin and opens no transaction, and there are no requests to pin, unpin or move a pin, so none needs the grant to manage the Fleet configuration. An operator pins, unpins or moves a pin by changing its declaration and applying it. The list of outdated pins stays, from [ADR-0057](0057-the-hub-applies-the-fleet-configuration-as-it-stands-and-logs-each-change.md).
