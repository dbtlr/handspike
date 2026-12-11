---
type: adr
title: "ADR-0036 - Outside skills and harness plugins come from a pinned commit that the Hub fetches"
description: "A skill or harness plugin from another repository is declared with its source, the ref it follows, and a pinned commit. The Hub fetches and caches it, decides where it lands, and sends it to the Agent. No Node runs the skills CLI or fetches from upstream."
status: superseded
superseded_by: ADR-0047
created: 2026-11-30
modified: 2026-12-11
---

# ADR-0036 - Outside skills and harness plugins come from a pinned commit that the Hub fetches

## Context

A skill or a harness plugin runs with its harness's full permissions. A harness plugin can also carry hooks, subagents, and programs.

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

A declaration without a full commit is invalid. The release names the commit, so the release fixes what runs on every Node, and rolling back to an earlier release restores the earlier commit ([ADR-0002](0002-handspike-acts-only-on-upstream-configuration.md)). How a pin moves to a newer commit is [ADR-0037](0037-a-pinned-version-moves-only-through-a-released-change.md). An outside skill also carries a `targets` block ([ADR-0038](0038-skills-and-rules-target-by-one-block-and-instructions-files-are-owned-whole.md)). A harness plugin is declared where [ADR-0018](0018-each-harness-is-one-provider.md) places a harness's plugins.

**The Hub fetches and caches.** The Hub keeps a local copy of each source repository. It resolves each pinned folder from that copy and keeps the content it resolved under its hash, so a commit stays installable if its upstream deletes it. A plan that names a commit not yet in the cache fetches it first. The plan shows the content of what changes, not only the commit. The check that reports a plan on a pull request ([ADR-0011](0011-the-hub-polls-for-pull-requests.md)) names each pin change by its source and commits, and shows none of its content, since a reader of the pull request may not have access to a private source.

**The Hub decides where it lands.** From an outside skill's targets and each harness's provider, the Hub works out which harness folders on which Nodes get the skill, and sends the files to the Agent. A Node never fetches from the source.

**Outside skills install like written skills.** The Agent installs an outside skill into each target harness's skills folder exactly as it installs a skill written in the Fleet configuration, and records what it wrote ([ADR-0013](0013-handspike-holds-only-what-it-wrote-in-shared-files.md)). A folder, or a link to one, already at that place is backed up and replaced, as an existing copy of a written skill is; a link's target, such as the skills CLI's shared copy, is left as it is ([ADR-0027](0027-handspike-marks-the-skills-it-installs-and-removes-them-once-undeclared.md)). The Agent removes a folder it wrote once no skill, written or outside, gives that harness. No Node runs the skills CLI, and handspike does not install it. When a written skill and an outside skill of one name target the same harness, the plan reports both, and the written skill is installed.

**Harness plugins come from handspike's own marketplace.** For a harness that installs plugins from a marketplace, the Hub places one local marketplace on the Node, which handspike owns whole. It holds the files of each declared harness plugin at its pinned commit, and lists only those. The harness's own CLI installs each one from it ([ADR-0017](0017-handspike-drives-native-tools.md)), so the harness cannot update a harness plugin past its pin. Every harness plugin is pinned, the harness vendor's included.

**Other copies stay unmanaged.** A skill folder that handspike did not write and that no declaration targets, and a harness plugin installed from any other marketplace, is an unmanaged item. Handspike reports it and never changes it. A harness plugin that the provider names as another program's stays out of that report ([ADR-0018](0018-each-harness-is-one-provider.md)).

## Considered options

- **Committing copies of each outside skill into the Fleet configuration, as `fleet` does.** The pin is what fixes what runs, and a pin does that without a copy. The plan shows the content diff the copy would have shown in review, and the Hub's cache covers an upstream that disappears.
- **The skills CLI on each Node, as ADR-0035 has it.** Every way the CLI reaches past its declaration needs its own refusal, and an upstream change runs on a Node with no review.
- **The Hub fetches with no pin in the configuration.** What runs would depend on the Hub's state, not on the release.
- **Pinning only third-party harness plugins, and letting the harness vendor's marketplace follow upstream, as the `hq` Fleet configuration does with a local marketplace of its own.** It leaves two kinds of harness plugin entry, and a vendor update changes what runs with no review.
- **Leaving harness plugin updates to the harness.** Nodes run different versions, and nothing reviews a change.

## Consequences

- Updating an outside skill or harness plugin is a planned and released change to the Fleet configuration, never something a Node does on its own.
- Planning reads the Hub's cache of sources as well as its checkout and its database ([ADR-0031](0031-the-hub-plans-and-pushes-runs-of-operations.md)). A plan that needs a commit from a source the Hub cannot reach fails and names the source.
- The cache is part of the Hub's state, so a backup of the Hub includes it. A Hub with an empty cache needs each source to still hold its pinned commit.
- A private source needs a credential, which the Hub holds as a secret ([ADR-0009](0009-the-hub-holds-secrets-and-extensions-declare-them.md)).
- Moving a Node from skills CLI copies to pinned skills needs no step by hand: each declared skill's folder is backed up and replaced. The skills CLI's lock and any copy that nothing declares stay as unmanaged items.
- A harness plugin installed from another marketplace stays installed beside a pinned one of the same name until an operator removes it.
- A declared harness plugin for a harness whose plugins cannot come from a local marketplace is an error in the plan, as ADR-0018 has for a harness plugin its provider cannot install.

## Changelog

- 2026-12-11: Superseded by [ADR-0047](0047-the-core-owns-primitives-lanes-and-composition-never-policy.md). Fetching outside skills and harness plugins at a pinned commit is a recipe or a lane, not a built-in flow. The code this record describes behaves as it says until it is removed.
