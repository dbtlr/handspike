---
type: adr
title: "ADR-0037 - A pinned version moves only through a released change, and the Hub reports what is behind"
description: "Outside skills and harness plugins are always pinned, and an operator moves a pin through a request that becomes a change to the Fleet configuration. Tools and harnesses follow their latest release unless pinned, and an operator can pin one through the Hub the same way. The Hub reports what is behind and moves nothing on its own."
status: proposed
created: 2026-11-30
modified: 2026-11-30
---

# ADR-0037 - A pinned version moves only through a released change, and the Hub reports what is behind

## Context

[ADR-0036](0036-outside-skills-and-harness-plugins-come-from-a-pinned-commit.md) pins every outside skill and harness plugin to a commit. Something has to move that pin when upstream changes. [ADR-0020](0020-tools-and-harnesses-track-their-latest-release.md) has global tools and harnesses follow their latest release, with a pin written by hand in a declaration as the exception. Under [ADR-0002](0002-handspike-acts-only-on-upstream-configuration.md), every change reaches a Node only once it is planned and released.

## Decision

**Moving a pin is a request.** An operator asks the Hub, through the CLI, to update one outside skill or plugin, or all of them. The Hub resolves each one's followed `ref` to its newest commit and opens a transaction that moves the `rev`. Its plan shows the content that changes. The transaction is released like any other change, and only then does the new commit reach a Node.

**The Hub reports what is behind.** On a schedule, the Hub checks each source for a newer commit on the followed `ref`, and reports each pin that is behind. It moves nothing on its own.

**Tools and harnesses follow their latest release unless pinned.** ADR-0020 still holds: a global tool or a harness follows its latest release by default, and the plan lists each upgrade. An operator can also ask the Hub to pin a tool to a version, either one named in the request or the one installed on a Node the request names. The Hub writes that pin into the Fleet configuration as a transaction, the same pin a declaration could state by hand. Once it is released, the tool is not upgraded automatically. A request to unpin removes the pin, and the tool follows its latest release again.

Every version that reaches a Node is either named in the release, or follows from a `latest` that the release declared.

## Considered options

- **The Hub opens a pull request for each newer upstream commit, on a schedule.** It depends on the optional pull-request route ([ADR-0011](0011-the-hub-polls-for-pull-requests.md)). It can be added later on top of this record, because a merged pull request is the same released change.
- **Outside skills and plugins follow `latest`, as tools do.** An upstream change would run on every Node with no review, and rolling back would not restore an earlier version.
- **Pin every tool, and move each pin by request.** Every upgrade of every tool would become a change made by hand.
- **Tools follow `latest`, and the Hub records the versions it resolved in a lock in the Fleet configuration.** The Hub would write to the Fleet configuration on its own.

## Consequences

- An outside skill or plugin falls behind its upstream until an operator moves its pin. The Hub's report shows how far behind it is.
- A harness installed with its vendor's installer updates itself ([ADR-0020](0020-tools-and-harnesses-track-their-latest-release.md)). A pin cannot stop that updater until the harness's provider can turn it off.
