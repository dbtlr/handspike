---
type: adr
title: "ADR-0057 - The Hub applies the Fleet configuration as it stands, and logs each change it applies to a Node"
description: "The Fleet configuration is a folder the Hub reads. Git and an upstream are optional, there is no release step, and the Hub records each change it pushes to a Node. Rolling back is the operator's."
status: accepted
created: 2026-12-17
modified: 2026-12-18
---

# ADR-0057 - The Hub applies the Fleet configuration as it stands, and logs each change it applies to a Node

## Context

[ADR-0002](0002-handspike-acts-only-on-upstream-configuration.md) planned release machinery. The Fleet configuration would be a git repository. The Hub would hold a checkout, commit each approved change and push it upstream. A release log would record each release, and rolling back would mean releasing an earlier state. [ADR-0011](0011-the-hub-polls-for-pull-requests.md) added an optional pull-request route on top.

None of it is built. The Hub reads the folder its `--fleet` option names, as it stands, each time it plans, applies or answers a report. It runs no git command, and nothing records which configuration a run came from. The Debian server and Mac pilots ran on that folder, and their operators managed its contents themselves. No working pattern from real fleets yet shows what release machinery should do, so building it now would be guesswork.

What the pilots did need was a record of what changed. The Hub records each run and each operation's status, and its [activity audit log](../activity.md) records attempts, outcomes and holds. But the changes a plan shows, such as a file to update or a package to install, are dropped once the run is pushed. An operator can see that operations ran, but not what they changed.

## Decision

**The Fleet configuration is a folder.** The Hub reads the folder its `--fleet` option names, as it stands when it plans: the folder given to `serve` for applies and catch-up, and the one given to `node plan` for that command. An operator may keep that folder in git, with or without a remote, and handspike neither requires git nor reads it. Applying a change writes nothing to the Fleet configuration, and there is no release that writes it. Whether a procedure stage may change it is settled with procedures ([ADR-0047](0047-the-core-owns-primitives-lanes-and-composition-never-policy.md)).

**Every change is still planned first.** Nothing from the Fleet configuration reaches a Node without passing a plan. Handspike's own programs are brought to the Hub's version without one ([ADR-0040](0040-the-hub-brings-every-agent-and-cli-to-its-version.md)). An apply pushes only the plan it showed ([ADR-0046](0046-a-cli-request-acts-on-its-own-node-and-apply-pushes-the-plan-it-showed.md)). The Hub finishes what an apply left owed at later reports, from a plan it makes then ([ADR-0031](0031-the-hub-plans-and-pushes-runs-of-operations.md)).

**There is no release step.** Handspike has no release command, transaction, upstream branch, release history or pull-request route. A change reaches a Node through an apply, and through the catch-up that finishes it.

**The Hub logs each change it applies to a Node.** When the Hub records a run it pushes, it records with it, in the same transaction, each change the plan showed for that run: its capture source, its action, its item and its description. A catch-up run is logged the same way. The activity audit log shows these changes beside the run's attempts and outcomes, so an operator can read what changed on a Node, when, and whether it completed. The log keeps no operation inputs, only the plan's description of each change, which leaves out a file's content, a key's value and a script's commands. A job change is the exception: its description writes out the job's declared command, arguments and schedule, as the plan shows them. Every field it records, the item as well as the description, is redacted as an operation's detail is ([ADR-0031](0031-the-hub-plans-and-pushes-runs-of-operations.md)). That redaction removes what capture redacts ([ADR-0048](0048-whole-file-capture-keeps-hashes-and-metadata.md)), so a secret value written into a job's declaration in a shape it does not know reaches the log.

**Rolling back is the operator's.** To undo a change, the operator restores the earlier declarations in the folder, from their own copy or from git, and applies them. Handspike keeps no earlier configuration and reverses no applied change on its own. A step's `down` still runs when an apply calls for that step's absence, and a procedure still rolls back through the `down` steps its recipe declares ([ADR-0047](0047-the-core-owns-primitives-lanes-and-composition-never-policy.md)). Reapplying earlier declarations reverses only what an apply can converge. It does not undo a one-off action that already ran, and it does not downgrade an installed package, which no package change does ([ADR-0037](0037-a-pinned-version-moves-only-through-a-released-change.md)); the operator downgrades by hand.

## Considered options

- **Build the release machinery of ADR-0002.** It needs git on the Hub, credentials to push upstream, and rules for interrupted releases and rollback that no real fleet has tested yet.
- **The Hub stores a snapshot of the folder at each release, and catch-up plans from the latest snapshot.** Unreleased edits would stay off a Node that catches up, at the cost of a release step and stored copies of the configuration that nothing else needs yet.
- **Change nothing, and rely on the activity audit log as it is.** An operator would still be unable to tell what a run changed.

## Consequences

- An edit saved in the folder can reach a Node that is behind at its next catch-up, without its own apply, because catch-up plans from the folder as it stands then. Operators keep unfinished edits out of the folder the Hub reads, for example by editing a copy and replacing the folder when the edit is complete.
- Rolling back depends on the operator keeping earlier versions of the folder. Git is one way to do that.
- A later decision can add release history or automatic rollback on top of the change log, once fleets show a working pattern.

## Changes to earlier decisions

- [ADR-0002](0002-handspike-acts-only-on-upstream-configuration.md) is superseded. Its rule that every change is planned first is restated above. Its git repository, upstream branch, request and pull-request routes, Hub commits, isolated changes and rollback by release are withdrawn.
- [ADR-0011](0011-the-hub-polls-for-pull-requests.md) is superseded. There is no pull-request route.
- [ADR-0001](0001-one-hub-and-an-agent-on-every-node.md), the Hub and consequences. The Hub reads the Fleet configuration from a folder, which need not be a git checkout. The review moves to the plan before an apply, not before a release.
- [ADR-0003](0003-observed-state-and-history-live-in-the-hubs-database.md), stores and consequences. The Fleet configuration folder, not a repository, holds settled configuration, and git is optional. The release log is replaced by the change log above, which records changes per Node and per run rather than per release, and does not support rolling back. The database needs its own backup whether or not the folder has a git remote.
- [ADR-0004](0004-operations-are-routine-unless-marked-attended.md), decision. Approving an apply's plan covers everything in that plan. Catch-up carries routine operations, as before.
- [ADR-0005](0005-tags-are-the-only-grouping.md), conflicts. Validation runs when the Hub composes a Node to plan it, so a conflict is caught at the first plan of a Node it affects after it is introduced.
- [ADR-0006](0006-a-workspace-bootstraps-once-and-links-on-every-node.md), shared records. Applying writes no declaration into the Fleet configuration, so how a workspace's shared records are created is settled when workspaces are planned again.
- [ADR-0012](0012-handspike-changes-nodes-and-heimdall-watches-them.md), what handspike owns. Handspike owns configuration and the record of what is installed. It has no releases.
- [ADR-0014](0014-the-cli-is-a-remote-control-for-the-hub.md), the Hub's role. The Hub plans and directs Agents. Applying writes no Fleet configuration, and the Hub releases nothing.
- [ADR-0015](0015-grants-set-what-a-node-may-ask.md), managing the Fleet configuration. Applying writes no configuration and no request asks the Hub to write it, so this grant lets a Node change nothing through the Hub. Whether a Node other than the Hub may change the Fleet configuration is left to a later decision.
- [ADR-0031](0031-the-hub-plans-and-pushes-runs-of-operations.md), when a plan starts and what an operation runs. A plan starts when an operator applies. There are no releases to start one. What a finished run left owed includes changes made to the folder during the run. "The released configuration" whose declared actions an operation may run is the Fleet configuration as the Hub reads it.
- [ADR-0033](0033-the-hub-makes-a-machine-a-node-over-ssh.md), consequences. A fleet's own recipes and script steps are part of the Fleet configuration and reach a Node only through a plan. A plan made at catch-up is not shown to anyone, as the consequences above say.
- [ADR-0037](0037-a-pinned-version-moves-only-through-a-released-change.md), moving and setting a pin. The Hub writes no pin and opens no transaction, and there are no requests to pin, unpin or move a pin, so none needs the grant to manage the Fleet configuration. An operator pins, unpins or moves a pin by changing its declaration and applying it. The Hub's list of outdated pins stays.
- [ADR-0047](0047-the-core-owns-primitives-lanes-and-composition-never-policy.md), procedures. A procedure stage that changes the Fleet configuration rested on ADR-0002. Whether and how a stage changes it is settled by the work that builds procedure stages. A procedure's rollback through the `down` steps its recipe declares stands.
