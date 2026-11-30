---
type: adr
title: "ADR-0036 - Outside skills and harness plugins come from a pinned commit that the Hub fetches"
description: "A skill or harness plugin from another repository is declared with its source, the ref it follows, and a pinned commit. The Hub fetches and caches it, decides where it lands, and sends it to the Agent. No Node runs the skills CLI or fetches from upstream."
status: proposed
created: 2026-11-30
modified: 2026-11-30
---

# ADR-0036 - Outside skills and harness plugins come from a pinned commit that the Hub fetches

## Context

A skill or a harness plugin runs with its harness's full permissions. A plugin can also carry hooks, subagents, and executables.

[ADR-0035](0035-a-skills-cli-command-is-kept-to-the-folders-handspike-checked.md) installs outside skills by running the skills CLI on each Node at `latest`. Checked against the real CLI, that command writes and removes folders that handspike cannot name before it runs. Each case needed its own refusal, and an upstream change reached every Node with no review. Harness plugins are declared by marketplace, and each harness updates them on its own schedule, so the installed version differs between Nodes and nothing reviews a change.

The skills CLI mostly fetches a folder from a git repository. The Hub can fetch it itself, without depending on that CLI.

## Decision

**A pin in the Fleet configuration.** An outside skill or a harness plugin is declared with:

| Field | Meaning |
|---|---|
| `source` | The git repository it comes from |
| `path` | The folder in that repository that holds it, when it is not the root |
| `ref` | The branch or tag an update follows |
| `rev` | The full commit that is installed |

A declaration without a full commit is invalid. The release names the commit, so the release fixes what runs on every Node, and rolling back to an earlier release restores the earlier commit ([ADR-0002](0002-handspike-acts-only-on-upstream-configuration.md)). How a pin moves to a newer commit is [ADR-0037](0037-a-version-moves-only-through-a-released-change.md).

**The Hub fetches and caches.** The Hub keeps a local copy of each source repository. It resolves each pinned folder from that copy and keeps the content it resolved under its hash, so a commit stays installable if its upstream deletes it. The plan shows the content of what changes, not only the commit.

**The Hub decides where it lands.** From the declaration's targets ([ADR-0038](0038-skills-and-rules-target-by-one-block-and-instructions-files-are-owned-whole.md)) and each harness's provider ([ADR-0018](0018-each-harness-is-one-provider.md)), the Hub works out which harness folders on which Nodes get each outside skill, and sends the files to the Agent. A Node never fetches from the source.

**Outside skills install like written skills.** The Agent installs an outside skill into each target harness's skills folder exactly as it installs a skill written in the Fleet configuration. It records what it wrote, and removes the folder once nothing declares it for that harness ([ADR-0013](0013-handspike-holds-only-what-it-wrote-in-shared-files.md)). No Node runs the skills CLI, and handspike does not install it. Two skills of one name, written or outside, that target the same harness on one Node are a validation error.

**Plugins come from handspike's own marketplace.** For a harness that installs plugins from a marketplace, the Hub places one local marketplace on the Node, which handspike owns whole. It holds the files of each declared plugin at its pinned commit, and lists only those. The harness's own CLI installs each plugin from it ([ADR-0017](0017-handspike-drives-native-tools.md)), so the harness cannot update a plugin past its pin. Every plugin is pinned, the harness vendor's included.

**Ownership follows the source.** A skill folder handspike did not write, and a plugin from any other marketplace, is an unmanaged item. Handspike reports it and never changes it. It becomes managed when a pinned declaration is added for it and the copy installed by other means is removed.

## Considered options

- **Committing copies of each outside skill into the Fleet configuration, as `fleet` does.** The pin is what fixes what runs, and a pin does that without a copy. The plan shows the content diff the copy would have shown in review, and the Hub's cache covers an upstream that disappears.
- **The skills CLI on each Node, as ADR-0035 has it.** Every way the CLI reaches past its declaration needs its own refusal, and an upstream change runs on a Node with no review.
- **The Hub fetches with no pin in the configuration.** What runs would depend on the Hub's state, not on the release.
- **Pinning only third-party plugins, and letting the harness vendor's marketplace follow upstream, as `hq` does.** It leaves two kinds of plugin entry, and a vendor update changes what runs with no review.
- **Leaving plugin updates to the harness.** Nodes run different versions, and nothing reviews a change.

## Consequences

- Updating an outside skill or plugin is a planned and released change to the Fleet configuration, never something a Node does on its own.
- A Hub with an empty cache needs each source to still hold its pinned commit. A backup of the Hub keeps the cache.
- A skill the skills CLI installed earlier is an unmanaged item. Where it sits in a folder handspike would install into, the install fails with nothing changed, and an operator removes the old copy once.
- A harness whose plugins cannot come from a local marketplace has no managed plugins until its provider names another way to pin them.
- The rules of ADR-0035, and the cases checked against the skills CLI, no longer apply once this record's code lands.
