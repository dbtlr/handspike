---
type: adr
title: "ADR-0043 - The Agent reports its state-shift log, and the Hub answers with what it holds"
description: "The Agent captures its Node on a schedule and appends one entry to its state-shift log for each provider whose result changed. Every report sends the entries the Hub does not hold yet, with a digest that chains each entry to those before it, and the Hub answers with the last entry it holds. The Hub's time on each entry is authoritative, and the Agent's is kept beside it. The Hub's Node state is the log folded in order. A digest that differs is a conflict: the Agent starts a new log, and the Hub records a gap in the Node's history. Every report names the Node's home folder and platform, and the answer to a recorded report names the Node's capture scope."
status: proposed
created: 2026-12-02
modified: 2026-12-07
---

# ADR-0043 - The Agent reports its state-shift log, and the Hub answers with what it holds

## Context

[ADR-0003](0003-observed-state-and-history-live-in-the-hubs-database.md) has each Agent keep its own state-shift log and replay it to the Hub after a lost connection, so the Hub keeps every Node's observed state and history. [ADR-0001](0001-one-hub-and-an-agent-on-every-node.md) has the Agent report on a schedule and whenever it comes back. [ADR-0041](0041-the-update-call-answers-at-once-and-a-step-succeeds-on-a-report-naming-its-attempt.md) has every report name the Agent's completed update attempts, and the Agent report promptly once it completes one, and leaves the report's schema and flow to the report protocol. [ADR-0040](0040-the-hub-brings-every-agent-and-cli-to-its-version.md) has the Hub record a gap when a Node's history breaks.

The Agent keeps its log in its state folder under a log identity it picks when it starts the log from nothing, and numbers its entries from 1. The Hub keeps each entry it receives under the Node, the log identity, and the sequence, and refuses to keep a different entry under a key it holds. The Agent's state can be restored from a snapshot, such as a virtual machine's, so an Agent can come back with a log identity the Hub has heard and entries the Hub holds with other content. An Agent's clock can also be wrong, so a time the Agent writes cannot order a Node's history or be trusted as when the Hub learned of something.

## Decision

**The Agent captures on a schedule and logs what changed.** Every check-in interval the Agent captures its Node, provider by provider, and compares each provider's result with the latest entry for that provider in its log. Each provider whose result differs becomes one `observed` entry holding the provider's whole new result: captured with its data, absent, skipped, or failed. The first capture under a new log identity records every provider. A capture is bounded in time: a provider still running when the bound passes is stopped and logged as failed, and so is every provider the capture had not reached; whatever a stopped provider returned is never logged as its result. A capture that does not end soon after its bound is abandoned, nothing from it is logged, and the check-in goes on. A provider result larger than the bound on one entry, a quarter of what a report carries, is logged as failed, naming its size, so every entry the log holds can be delivered with the report's other facts. The default interval is 15 minutes, which an option of the Agent's service command changes, and each wait varies by up to a tenth either way, so Agents paired at one moment do not report together. A check-in captures and then reports, and the Agent checks in as soon as it starts. A prompt report reports without capturing. The Agent runs one check-in or report at a time.

**Each entry chains to the ones before it.** Every entry carries a digest: SHA-256 over the digest of the entry before it, or nothing for the first, and the entry's sequence, time, kind, and payload in canonical JSON. Two logs under one identity hold the same entries up to a sequence exactly when their digests at that sequence are equal. The Agent computes the digest when it appends an entry. The Hub computes it again for each entry it receives and refuses a report holding an entry whose digest is not that computation, as malformed.

**One route carries every report.** The Agent reports with `POST /api/v1/report`, behind the version check and its credential ([ADR-0040](0040-the-hub-brings-every-agent-and-cli-to-its-version.md), [ADR-0042](0042-bearer-credentials-and-the-hub-pairs-and-revokes-a-node.md)). A report names:

- the log: its identity, when it was created, and its origin, which says why it was started from nothing;
- `after`: the sequence and digest of the last entry the Agent takes the Hub to hold, or none;
- the entries after it, in sequence order, as many as fit a report's bounds on entries and on bytes;
- the Agent's instance identity, its version and that of the Node's CLI, and the check-in interval it runs at;
- the Node's home folder and its platform, as the Agent's runtime names them;
- the formulas the Agent holds, each with its version, and, once fleet bundles exist, the bundle's version ([ADR-0032](0032-operations-are-carried-out-by-formulas.md));
- the Agent's completed update attempts, the whole list from its update record ([ADR-0041](0041-the-update-call-answers-at-once-and-a-step-succeeds-on-a-report-naming-its-attempt.md)).

A report grows only by adding fields, and the Hub refuses a field it does not know, as it does in every request ([ADR-0040](0040-the-hub-brings-every-agent-and-cli-to-its-version.md)); a Hub knows every field of every version up to its own, which covers every Agent it accepts. Entry kinds only add, under the same rule. Each answer grows only by adding fields, and the Agent ignores a field it does not know.

**Every answer names the last entry the Hub holds.** Once a report has passed the version check and the credential check, the Hub answers it with the log identity and the sequence and digest of the last entry it holds from that log, or none, whatever else the answer says. A recorded report is answered 200. The Agent compares the digest the Hub names with its own entry at that sequence: when they differ, or the Hub names a sequence beyond the last one in its log, the Agent's log and the Hub's have forked, which is a conflict. Otherwise the Agent keeps the answer in memory and sends what follows it next. After it starts, and after a report that got no answer, the Agent's first report names no `after` and carries no entries, and learns where the Hub stands. That report is the Agent coming back ([ADR-0001](0001-one-hub-and-an-agent-on-every-node.md)). When more entries wait than one report carries, the Agent reports again at once until the Hub holds them all.

The Hub records a report's entries in order, each one only if it follows the last entry it holds from that log. It ignores an entry it already holds with the same digest, and records nothing from an entry whose sequence is not the next one. The answer then names where it stands, and the Agent sends from there. Recording the entries, the Node state they fold into, and the report's other facts is one transaction.

**The answer to a recorded report names the Node's capture scope.** What a capture reads depends on two values the Fleet configuration declares for the Node: the workspace root, and the paths of the files the configuration owns. Together they are the Node's capture scope. The Hub composes the configuration of the host whose name is the Node's, from its checkout of the Fleet configuration ([ADR-0001](0001-one-hub-and-an-agent-on-every-node.md)), and names the capture scope in its answer to every report it records, with the paths in one fixed order, so one configuration always gives one capture scope. The Agent learns nothing else of the configuration. The Hub names no capture scope when it has no checkout, when the checkout has no host of the Node's name, and when it cannot read that host's configuration. None of these changes how the Hub records the report.

The Agent keeps the capture scope it was last given in its state folder, and every capture uses it, the one before a run ends included ([ADR-0044](0044-the-hub-pushes-a-run-in-one-call-and-the-agent-logs-each-status.md)). An Agent that was never given one captures at the default workspace root `~/workspaces` and reads no declared file. When an answer names a capture scope that differs from the one the Agent holds, the Agent keeps the new one and checks in again at once, so the Hub soon holds state captured with it. An answer that names none leaves the Agent's capture scope as it is.

**The Hub's time is authoritative.** The Hub records each entry at its own time, which is when the Node's history says the change was learned, and keeps the Agent's time of the entry beside it as the Agent's account. The Hub never refuses an entry for its time. When an entry's own time is more than five minutes ahead of the Hub's, the Hub records the skew as the Node's last report problem, so a wrong clock shows. A report that carries no entries leaves the problem as it was. A Node's history is ordered by its logs and their sequences, never by either time.

**The Agent's log keeps every entry.** The Hub's answer is the only record of what it holds, so nothing on the Agent marks an entry as delivered, and an Agent that cannot reach the Hub keeps capturing and logging on its schedule. It tries the report again after a wait that doubles from 30 seconds up to the check-in interval, and the wait returns to 30 seconds only once the Hub holds every entry. A report the Hub refuses as too large is no answer like any other.

**Node state is the log folded in order.** The Hub keeps each Node's state as the latest result of each provider, taken from the Node's current log in sequence order. A Node's current log is the last new log identity the Hub recorded for it. When a new log identity arrives, the Hub starts the Node's state over from that log's entries. So an Agent that reports every entry after a lost connection leaves the Hub with the same state and the same history, in the same order, as one that never lost it. A completed operation ([ADR-0031](0031-the-hub-plans-and-pushes-runs-of-operations.md)) reaches the Node's state through the log too, by what the capture the Agent makes before it ends a run logs; the `run` and `operation` entries that carry a run's statuses do not change the Node's state ([ADR-0044](0044-the-hub-pushes-a-run-in-one-call-and-the-agent-logs-each-status.md)).

**A fork is a conflict.** The Hub answers 409 with `{"code":"log_conflict"}`, after recording the report's entries up to the first one that conflicts, when `after`, or an entry of the report, names a sequence the Hub holds from that log with another digest. It answers 409 and records nothing when the log identity is one the Node used before its current log. An entry the Hub learned from the answer to a push or a withdrawal, before it held it, is part of this check, and so is an acceptance of a run the Hub never pushed, holds as refused or withdrawn, or holds as accepted at another place ([ADR-0044](0044-the-hub-pushes-a-run-in-one-call-and-the-agent-logs-each-status.md)). With the Agent's own check of each answer, these cases mean the Agent's state was restored from a snapshot or put back, or that a report reached the Hub from a process that no longer runs. On a conflict the Agent moves its log aside, as it does for a log it cannot read, starts a new log identity whose origin names the conflict, captures, and reports. The Agent never changes or deletes an entry the Hub holds.

**A new log identity is a gap.** When a new log identity arrives from a Node the Hub has heard from before, the Hub records a gap in the Node's history before it records the new log's entries: when the Hub heard the new log, the log before it and the last sequence the Hub holds from it, and the new log's identity, creation time, and origin, which give the reason. The Hub cannot know what changed on the Node between the two logs. Only the first log the Hub ever hears from a Node is not a gap, whether or not the Node was paired again since.

**The Hub keeps the facts of each Node's last report.** For each report under the Node's current log or a new one, whether or not it records entries, it keeps when it heard from the Node, the instance identity, the Agent's and the CLI's versions, the check-in interval, the formulas, the completed attempts, and the Node's home folder and platform, and the last report problem until a report with entries brings none. A Node the Hub has not heard from for three of its check-in intervals is silent. Silent is about reports only: whether a Node is offline is the Hub's attempt to reach it ([ADR-0040](0040-the-hub-brings-every-agent-and-cli-to-its-version.md)).

**The Agent reports at once whenever it records an attempt as completed** ([ADR-0041](0041-the-update-call-answers-at-once-and-a-step-succeeds-on-a-report-naming-its-attempt.md)): at its start, after placing a CLI, or on answering an update call `current`, outside its schedule.

## Considered options

- **An entry per changed item, as a patch.** History would be finer and smaller, at the cost of a diff format for every provider's data, and a replay that depends on applying patches in exactly the right order.
- **The whole Node state in every report, beside the log.** Two sources of truth, and the Hub could not rebuild the Node's state at a point in time from its history.
- **A mark on the Agent of what the Hub holds.** One more piece of state to keep in step, which a restore of either side makes disagree with the other.
- **A separate route for coming back.** It does what the first report after a start already does.
- **Checking only the sequence the Hub holds.** A restored Agent that logs new entries before it reports reaches past the Hub's sequence with entries the Hub never compares, and history forks without a sign.
- **The Hub rewinding a Node's history to the restored point.** It breaks the append-only log and erases what happened.
- **Refusing a restored Agent until an operator acts.** The Node goes dark over an event the Agent can recover from.
- **Refusing entries timed ahead of the Hub's clock.** Correcting the Agent's clock does not change the times it already wrote, so its entries would wait until the Hub's clock passed them, and every later entry with them.
- **Shifting every entry by the Agent's measured clock offset.** It is wrong whenever the clock jumped while the Agent was away, and adds a correction rule to the contract.
- **A call the Hub pushes to set the capture scope.** The capture scope would be current at once, at the cost of a route with its own handling of a call that gets no answer. A Node that was away would still need the report that brings it back to start that call.
- **The capture scope inside each run.** A Node with nothing to change would never learn it, so its state would stay captured with the default.

## Consequences

- The report's shape is part of the API between the Hub and the Agent, and grows only by adding, so a Hub reads every report from an Agent inside its version window.
- A Node's history between two logs is a recorded gap, never a guess.
- After a lost connection, the Hub's times on the replayed entries are when it heard of them, not when they happened; the Agent's times say when they happened, as far as its clock knew.
- A provider whose result carries something that changes on every capture logs an entry on every check-in.
- The Agent's log grows with every change for as long as the Agent runs.
- An entry does not say which capture scope it was captured with. After the Fleet configuration changes a Node's capture scope, the Node's state follows one check-in later, at the capture the Agent makes on learning the new one.
- The Hub reads its checkout of the Fleet configuration to answer a report. A checkout it cannot read costs a Node its capture scope, never its report.
- Drift, from the desired state the Agent keeps ([ADR-0032](0032-operations-are-carried-out-by-formulas.md)), joins the report as a field when it is built. The runs the Agent holds and their statuses travel as entries ([ADR-0044](0044-the-hub-pushes-a-run-in-one-call-and-the-agent-logs-each-status.md)).

## Changelog

- 2026-12-02: The `run` and `operation` entry kinds carry a run's statuses, an entry the Hub learned from the answer to a push or a withdrawal is part of the fork check, and a completed operation reaches the Node's state by the capture before its run ends, from [ADR-0044](0044-the-hub-pushes-a-run-in-one-call-and-the-agent-logs-each-status.md).
- 2026-12-07: A report names the Node's home folder and platform, which the Hub keeps with the facts of the Node's last report. The answer to a recorded report names the Node's capture scope, which the Agent keeps and captures with.
