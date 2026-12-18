---
type: adr
title: "ADR-0047 - The core owns primitives, lanes, and how they compose, never policy"
description: "Handspike's core is the machinery that moves a change and the small set of primitives and lanes a fleet composes. How a fleet is set up is the fleet's recipes, written in the Fleet configuration. Mechanism and faithful adapters may be built in; policy never is. Making a machine a Node is placing and pairing an Agent in one account."
status: proposed
created: 2026-12-11
modified: 2026-12-18
---
# ADR-0047 - The core owns primitives, lanes, and how they compose, never policy

## Context

Handspike exists so that an operator, most often an AI harness, can state how a fleet is set up while handspike keeps the machinery: where each declaration applies, what is settled or behind on each Node, what to push where, how an offline Node catches up, and what has drifted ([ADR-0001](0001-one-hub-and-an-agent-on-every-node.md), [ADR-0031](0031-the-hub-plans-and-pushes-runs-of-operations.md), [ADR-0043](0043-the-agent-reports-its-state-shift-log-and-the-hub-answers-with-what-it-holds.md)). Its predecessors grew because an operator asked a harness to set up machines, and each time the harness wrote the machinery itself.

The code copied from `hq` brought that tool's content with it, and the records 0017 to 0029 restated it: a closed set of providers and formulas, one adapter for each harness, fixed commands, paths, and privilege in each formula, dependencies between kinds of things written into the planners, single-tool workflows for skills, workspaces, and shells, and built-in rules for when a thing is settled. None of it can change without a release of handspike, and the extension route of [ADR-0007](0007-extensions-are-packages-on-a-data-contract.md) and [ADR-0008](0008-new-capability-starts-as-configuration.md) was never built. A fleet that wants a different package manager, a harness the adapters do not know, or no root on a Node has no way to say so.

## Decision

**The core owns the machinery, the primitives, the lanes, and how they compose. A fleet owns what it does with them.** The machinery is what moves a change: the Hub, the Agent, and the CLI, plans, runs, reports, catch-up, drift, the executors and their path rule ([ADR-0034](0034-an-executor-checks-every-path-as-text.md)), versions, pairing, and grants. Everything that says how a particular thing is set up on a particular fleet is a **recipe** in the Fleet configuration.

**Primitives** are the core's kinds of declaration, stated as data. Handspike probes each, settles it, and checks it for drift, and backs up what a file, a link, or a key replaces:

- a **file**: its content, its mode, and whether it is present;
- a **link**: a symbolic link to a target;
- a **key**: a value at a path in a JSON, TOML, or YAML file, held as [ADR-0013](0013-handspike-holds-only-what-it-wrote-in-shared-files.md) sets;
- a **script**: a bash check, an apply, and an optional down, with inputs passed in and outputs read back. Its check passing means the thing is settled, and running the check again is its drift test.

A script is the way out for what is specific to one fleet. It is never how a lane is built.

**A lane is a pre-built interface for one kind of upkeep,** in the core, with unit tests. The first is packages: every manager answers what is installed and at which version, what is outdated, and how to install, upgrade, and remove, and handspike tracks on top of those answers what was declared, what was not, what it installed, what drifted, and which Nodes are behind. A lane's **adapters**, one for each tool, are TypeScript in the repository, tested against the real tool. A tool is added to a lane by changing handspike and contributing the change; there is no plugin mechanism. A kind of upkeep becomes a lane when, without it, an operator would have to build machinery to keep it: tracking what is installed, what is current, and what changed. A choice about how a fleet wants things is a declaration, not a lane.

**Mechanism and faithful adapters may be built in. Policy never is.** An adapter reports what its tool says. Whether a thing upgrades, whether `latest` or a range of versions counts as settled, which operations run with elevated privilege, and what waits on what are options of a declaration, each with a default. A tool is handed what is declared ([ADR-0039](0039-a-native-tool-gets-the-declared-value-and-paths-compare-in-one-form.md)).

**Declarations compose by selection and substitution.** Tags and scopes say where a declaration applies ([ADR-0005](0005-tags-are-the-only-grouping.md)). A **variable** is a value declared once and named from other declarations, such as the version of a service its server and its clients share. A **procedure** is a named recipe of stages, run with inputs: a stage is either steps on the Nodes a selector picks, or a change to the Fleet configuration that the Hub plans and applies wherever it lands, as any change is planned first ([ADR-0002](0002-handspike-acts-only-on-upstream-configuration.md)). A stage starts when the one before it succeeded. A **declared action** stays for what has no state to check: a named command a declaration states, which handspike runs on request and records ([ADR-0031](0031-the-hub-plans-and-pushes-runs-of-operations.md)). A step may produce outputs that later steps and downs name, and may declare a **down** that undoes it. A procedure declares whether a failure rolls back or stops, and rolls back by default when a down exists: the failed step's down runs first, then each completed step's down in reverse order, and a down that fails stops the procedure with a report of what it left.

**Making a machine a Node is placing an Agent in one account and pairing it.** The Hub reaches the machine over SSH as the account the declaration names, places the Agent there, and pairs it ([ADR-0010](0010-the-hub-pairs-an-agent-over-ssh.md)). Nothing else is required beyond the network the Hub's traffic needs, which today is a tailnet ([ADR-0042](0042-bearer-credentials-and-the-hub-pairs-and-revokes-a-node.md)): a Node can be one account with no root, whose operator keeps only its home folder in step. The Hub's own account, sudo rules, a tailnet, and locking a machine down ([ADR-0033](0033-the-hub-makes-a-machine-a-node-over-ssh.md)) are a **pattern**, a recipe handspike ships that a fleet may use, change, or leave out.

**Which operations need elevated privilege is discovered or declared.** The Node's effective recipe can request sudo for individual commands or root for a whole step, with a separate choice to keep its check under the managed account. Discovery records a need for sudo until an authorized run completes the operation. Only an explicit declaration starts a step as root ([ADR-0050](0050-authorize-sudo-for-one-apply-run.md)). No formula fixes this policy.

**The package lane separates discovery from selection.** The fleet chooses an exact version, a range, `latest` or install-only by omission. The adapters expose the candidate and the reason an update is held. Debian comparisons follow dpkg ordering and ranges use only apt’s preferred candidate. For mise the item’s `options.minimumReleaseAge` overrides the scoped `mise.minimumReleaseAge` setting. With both omitted mise supplies the default. A zero delay still enforces the range. Selection uses mise’s age-filtered releases before handing it an exact target, since exact releases bypass its filter. See [Managing packages](../packages.md) for the declaration grammar.

The fleet chooses which installed packages may advance between applies, through `autoUpdate: true` on a range or `latest`. A narrower item replaces that choice with the declaration. The Node file selects `packageUpdateInterval` in seconds. The package lane implements this bounded check at check-in without introducing a general scheduled jobs lane.

## Considered options

- **Recipes only, with no lanes.** The smallest core. Package managers differ in ways a short script handles badly, such as how each reports what is outdated and how taps and casks are named, and every fleet would map them again. Upkeep that every fleet needs belongs in the core, tested once.
- **The common tools built into the core with their policy, as copied from `hq`.** Works at once for the fleet it was written for. Every other fleet needs a release to differ, which is the problem this record exists to remove.
- **Lanes whose adapters a fleet writes as scripts or plugins.** Flexible, but an adapter is where the edge cases of a tool live, and a script or a plugin loaded at run time is the hardest place to test them. A finite set of tools matters, and adding one to the repository is cheap.
- **Adoption that always takes root.** It gives the Hub a way back into every Node, and it rules out a Node where the operator has only their own account.

## Consequences

- The formulas, planners, capture providers, and harness adapters that encode one tool's workflow leave the core. A case that is still wanted comes back as a recipe, a pattern, or an adapter on a lane, tried on the test rig.
- A formula remains the core's internal contract (probe, check, apply, verify; [ADR-0032](0032-operations-are-carried-out-by-formulas.md)), which each primitive and each lane adapter implements. A fleet does not write formulas.
- The records that carried `hq`'s policy are superseded by this one: [0017](0017-handspike-drives-native-tools.md), [0018](0018-each-harness-is-one-provider.md), [0019](0019-every-app-on-a-node-has-a-declared-source.md), [0020](0020-tools-and-harnesses-track-their-latest-release.md), [0022](0022-a-workspace-is-a-declared-clone-whose-mise-config-handspike-trusts.md) to [0027](0027-handspike-marks-the-skills-it-installs-and-removes-them-once-undeclared.md), and [0029](0029-shell-startup-files-are-built-from-ordered-fragments.md), with [0007](0007-extensions-are-packages-on-a-data-contract.md), [0008](0008-new-capability-starts-as-configuration.md), [0035](0035-a-skills-cli-command-is-kept-to-the-folders-handspike-checked.md), [0036](0036-outside-skills-and-harness-plugins-come-from-a-pinned-commit.md), and [0038](0038-skills-and-rules-target-by-one-block-and-instructions-files-are-owned-whole.md). Where code was built for them, it still behaves as they say until it is removed.
- A Node without the Hub's account, without root, or off a tailnet is a supported shape. Lanes that need root report that the Node cannot carry them, and protecting the Hub's and the Agent's traffic off a tailnet is settled before any real Node relies on it ([ADR-0042](0042-bearer-credentials-and-the-hub-pairs-and-revokes-a-node.md)).
- A recipe that grows into a large script is a sign that a primitive or a lane is missing, and is the evidence for adding one.

## Changelog

- 2026-12-13: Recipes choose the account. Discovery affects scheduling and leaves that choice alone. See [ADR-0050](0050-authorize-sudo-for-one-apply-run.md).
- 2026-12-15: A lane adapter runs through sudo the changes its tool cannot make without root, as apt's does; the declaration still chooses when the Hub needs authorization for them ([ADR-0050](0050-authorize-sudo-for-one-apply-run.md)).
- 2026-12-15: Define how package declarations select eligible manager releases.
- 2026-12-15: Keep the opt-in and update interval in the Fleet configuration.
- 2026-12-17: [ADR-0056](0056-network-recovery.md) requires attended changes for selected VPN and firewall packages. A fleet may mark further network effects. The list does not select packages for installation.
- 2026-12-17: A procedure stage that changes the Fleet configuration rested on ADR-0002. Whether and how a stage changes it is settled by the work that builds procedure stages. Rollback through the `down` steps a recipe declares stands, from [ADR-0057](0057-the-hub-applies-the-fleet-configuration-as-it-stands-and-logs-each-change.md).
- 2026-12-18: Declarations compose by repetition as well: a set of declarations is declared once with named inputs and repeated for each entry that supplies them, with no conditions. The work that builds it settles its format. A workspace is placed on a Node by a fleet recipe repeated this way, from [ADR-0058](0058-the-operator-bootstraps-a-workspace-and-a-repeated-recipe-places-it.md).
