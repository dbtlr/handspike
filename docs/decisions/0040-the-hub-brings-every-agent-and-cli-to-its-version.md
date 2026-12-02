---
type: adr
title: "ADR-0040 - The Hub brings every Agent and CLI to its own version, and serves them two minor versions back"
description: "The CLI, the Hub, and the Agent share one handspike version. The Hub accepts an Agent or a CLI up to two minor versions older than itself, refuses any other, and brings each Node's Agent and CLI to its own version: through an update call whose shape never changes, then by reinstalling the Agent over SSH, then by an operator. An operation names its formula's version, and the Agent carries it out only with that exact version."
status: proposed
created: 2026-11-30
modified: 2026-12-01
---

# ADR-0040 - The Hub brings every Agent and CLI to its own version, and serves them two minor versions back

## Context

Handspike is three programs that talk over HTTP: the CLI sends requests to the Hub, and the Hub and each Agent call each other ([ADR-0001](0001-one-hub-and-an-agent-on-every-node.md), [ADR-0014](0014-the-cli-is-a-remote-control-for-the-hub.md)). They are installed at different times on different machines, so at any moment they can run different versions. [ADR-0014](0014-the-cli-is-a-remote-control-for-the-hub.md) leaves the API needing a compatibility rule. A Node can be offline through several new versions of handspike, such as a laptop left closed. An operator can also install a CLI by hand that is newer than the Hub.

Formulas have versions of their own. An Agent reports the formulas it holds and their versions, and the Hub sends an operation only to an Agent that holds its formula ([ADR-0031](0031-the-hub-plans-and-pushes-runs-of-operations.md), [ADR-0032](0032-operations-are-carried-out-by-formulas.md)). An operation names its formula but not that formula's version. Most formulas' inputs schemas drop a key they do not know. An Agent with an older version of a formula could then carry out an operation planned for a newer one, without a field it was meant to read.

## Decision

**One version.** The CLI, the Hub, and the Agent are built from one commit and carry one handspike version, written as `major.minor.patch` in semantic versioning. Each new version of handspike is built as all three programs.

**The Hub brings each Node to its own version.** An operator updates the Hub. The Hub then brings every Node's Agent and CLI to the Hub's version, downward as well as upward, so a Hub put back to an earlier version takes its Nodes back with it. An Agent that is not at the Hub's version receives no run and no formula bundle until it has been brought to it; operations the Hub carries out itself over SSH for that Node do not wait. A Node offline through a new version is brought to it when the Hub next reaches it. Until its Agent and CLI are at the Hub's version, the Node is behind, and the reason names the version it waits for.

Handspike's own programs are not part of the Fleet configuration, so bringing a Node to the Hub's version is not a planned change ([ADR-0002](0002-handspike-acts-only-on-upstream-configuration.md)): the Hub's version is what it brings the Node to. It is not an operation either, so a Node marked attended ([ADR-0004](0004-operations-are-routine-unless-marked-attended.md)) is brought to it like any other; attended marks govern the Node's operations.

**The Hub accepts a caller up to two minor versions older.** A Hub at version `M.m.p` accepts a request from a CLI, and a call from an Agent, when the caller's version is at least `M.(m-2).0`, or `M.0.0` when `m` is below 2, and at most the Hub's own version, by semantic versioning's order, prerelease included. The floor is never above the Hub's own version, so a caller at exactly the Hub's version, prerelease included, is always accepted. The Hub refuses every other version, so a version below that floor, such as a prerelease of it, another major, or anything newer than the Hub, down to its patch or prerelease, is refused. The rule counts `0.x` minors the same way from the first version, so a Hub at `0.5.2` accepts `0.3.0` to `0.5.2` and refuses `0.5.3`, `0.6.0`, and `0.2.9`.

Inside the window the API only grows. A request field a new version adds is optional, so an older caller can omit it. A receiver of a request rejects a field it does not know, and a reader of a response ignores one. A version may stop using a request, a field, or a call. The Hub keeps serving it while any version that still uses it is inside its window, so it may be removed from three minor versions after the last version that used it: a field last sent by `0.3` callers is removed in `0.6`, whose window starts at `0.4`.

**Each request and call states its version, and the check comes first.** Every request and call between the three programs carries a `Handspike-Version` header, giving the sender's program and version, such as `cli/0.6.0`. A CLI serving MCP ([ADR-0014](0014-the-cli-is-a-remote-control-for-the-hub.md)) sends as the CLI. The receiver checks the header before it checks the caller's credential. The header's name and the format of its value never change.

A refused request or call is answered with HTTP status 426 (Upgrade Required) and a body that never changes in shape:

| Field | Holds |
|---|---|
| `code` | `version_unsupported` |
| `sender` | The header's value as it was sent, or none when the header was missing |
| `receiver` | The receiver's program and version |
| `accepted` | The range the receiver accepts, such as `0.3.0` to `0.5.2` |
| `remedy` | One sentence on what to do |

Any version of the CLI can read the answer of any version of the Hub. A CLI at `0.6.0` that asks a Hub at `0.5.2` is answered 426 and prints the answer: the CLI is handspike 0.6.0, the Hub runs 0.5.2 and accepts CLIs from 0.3.0 to 0.5.2, so either update the Hub or install the Hub's version on this Node. A CLI process started before its binary was replaced, such as one serving MCP, sends its old version until it is started again, and the remedy says so.

A refusal changes nothing on the Hub. The Hub learns a Node's versions only from its own records and from the Agent's reports, which also name the version of the CLI that handspike installed on the Node. A request's header decides only the answer to that request: a CLI elsewhere on the Node is not the Node's CLI. The Hub records a Node at an unknown version from the moment it starts bringing it to another version until a step succeeds. For every Node whose Agent or CLI is not known to be at its version, the Hub records the Node as behind and starts the steps below, and for a Node it cannot reach it tries again on a schedule, since a refused check-in tells it nothing.

The Hub calls an Agent at another version only through the update call. Every other call to that Agent waits until it is at the Hub's version. An Agent therefore accepts the update call from a Hub at any version, and every other call only from a Hub at its own version. On the update call the Hub presents its credential in a form that the Agent's version accepts.

**A Node is brought to the Hub's version in three steps,** each tried only when the one before it fails. The Hub works one step at a time for a Node, and sends it no run while a step is under way. Steps 1 and 2 each end, in success or in failure, within a bound the Hub sets, so no Node waits in either for ever. Step 3 waits for the operator, with no bound.

1. **The update call.** The Hub calls the Agent's update call, which carries the version, the Agent's and the CLI's binaries for the Node's operating system and architecture, and each binary's SHA-256. The Agent checks each hash, lets the operation it is working on finish, ends the runs it holds as below, puts the binaries in place, and restarts. When only the CLI differs, it puts the CLI in place and neither restarts nor ends its runs. When neither differs, the call changes nothing. The step fails when the Agent refuses the call, including when it refuses the Hub's credential.
2. **Reinstall over SSH.** The Hub stops the Agent's service over its own key, installs both binaries in place, and starts the service. This is the install part of making the machine a Node ([ADR-0033](0033-the-hub-makes-a-machine-a-node-over-ssh.md) step 4) without pairing: the Agent's credentials and its local state stay in place. An operation the stop interrupts is failed, as after a restart.
3. **An operator.** When both fail, the Node stays behind, and the reason names both failures. An operator recovers the Node, through SSH or the machine's console. The Hub does not try the first two steps for that Node again until an operator asks, or the Hub's version changes, even when the Node goes offline and returns.

Steps 1 and 2 succeed only on a report made after the step's call took effect, naming both the Agent and the CLI at the Hub's version. When the step restarts the Agent, only a report from the Agent the step started counts; a report from the Agent that ran before it does not. A step has not succeeded while the Agent still refuses the Hub's credential on its calls. Step 3 ends the same way, on such a report after an operator has recovered the Node.

The update call's path, request, and answer never change in shape once the first version that serves it ships. That shape, when the Agent answers, how the Hub tells the Agent the step started from the one before it, the bound on each step, how an Agent keeps accepting the credential form an earlier Hub presents, and how the Hub confirms the Agent accepts its credential after a step, are designed and reviewed with the Agent service that first serves the call, and must keep the rules above.

When the Hub can reach neither the Agent nor the machine over SSH, the Node is offline, not failed, and the Hub tries again on its schedule. A Node with a barrier still waiting for the Hub's check, which the Hub cannot reach, has failed that barrier ([ADR-0033](0033-the-hub-makes-a-machine-a-node-over-ssh.md)), and is not merely offline.

The update call is the only call through which the Agent's version changes, for an Agent inside the window and outside it. A CLI that is at another version while its Agent is at the Hub's version is brought to it through the same call, which then changes only the CLI.

**An Agent at a new version ends the runs it held.** When an Agent starts at another version than the one it ran before, it holds no run from before. An operation that had already completed or failed keeps its status. An operation still working when the Agent stopped, which happens only when step 2 or a crash stopped it, is failed, and a declared action in that state has its outcome recorded as unknown, as [ADR-0031](0031-the-hub-plans-and-pushes-runs-of-operations.md) does for a run the Agent no longer holds. Every operation of those runs that had not started is skipped, because the run stopped. The Agent keeps the statuses the Hub has not yet received in its local state, in a form every version reads, and its first check-in at the new version carries them with the runs it ended, so the Hub records them before it plans. [ADR-0031](0031-the-hub-plans-and-pushes-runs-of-operations.md)'s rule for a run the Agent no longer holds applies only to a run the Agent neither holds nor reports as ended. A barrier that the Hub had not yet checked when its run ended is checked before the Hub plans anything more for the Node. The Hub then plans again the operations that did not complete, following [ADR-0031](0031-the-hub-plans-and-pushes-runs-of-operations.md): a declared action whose outcome is unknown runs again only when someone asks.

**An Agent's local state moves forward.** A version reads, or migrates, the local state of every earlier version, such as its state-shift log, so what an Agent recorded while it was away is still replayed when it returns ([ADR-0003](0003-observed-state-and-history-live-in-the-hubs-database.md)). A version that finds local state written by a later version, which it cannot read, moves that state aside, starts with none, and reports its Node's whole state afresh. The Agent's credentials and the statuses it has not yet delivered are never part of what it moves aside, since every version reads them. The Hub records that the Node's history has a gap, and when, and plans every thing it manages on the Node again, as below, since the desired state the Agent kept is gone.

**An operation names its formula's version.** The Hub puts the version of the formula it planned against in each operation, beside the formula's name. The Agent carries out the operation only when it holds that exact formula and version. When it does not, the operation fails, and its detail names both versions. The same holds for an operation the Hub carries out itself over SSH: after the Hub's version changes, an operation planned with a formula version it no longer holds fails, naming both versions, and is planned again. The Hub's planning, against the formulas the Agent reports, remains the guard that keeps such an operation from being sent ([ADR-0031](0031-the-hub-plans-and-pushes-runs-of-operations.md)). The check on the Agent catches what planning missed.

A formula's inputs schema rejects a key it does not know, rather than dropping it, so inputs meant for another version of a formula never run with a field missing.

The desired state an Agent keeps for finding drift ([ADR-0032](0032-operations-are-carried-out-by-formulas.md)) names the formula version that reached it. Whenever the formulas an Agent holds change, at a new version or with a new bundle, the Agent drops the desired state whose formula version it no longer holds, and reports what it dropped. The Hub plans each of those things again from the latest release: when the release still declares it, the operation names the formula's current version, and the formula's check completes it with nothing changed when the thing still holds, so the Agent keeps its desired state again. No operation applies a thing the release no longer declares again; its removal is planned as for any thing that stops being declared. The Hub does the same with the desired state it keeps for what it carries out itself over SSH, when its own version changes.

A fleet's formula bundle names the handspike version that built it. When the Hub's version changes, the Hub builds the bundle again from the latest release, and pushes it to each Agent once the Agent is at the Hub's version.

## Considered options

- **Each program with its own version, and an API version that alone decides compatibility.** It pays off only when the programs are built on separate schedules, and they are built from one commit.
- **Each program updating itself from the builds of each new version.** Any program could then be ahead of any other, and the rule would have to cover every direction.
- **Operators updating each program by hand.** Nothing would bound how far apart the versions drift, or in which order.
- **The same `major.minor` only, any patch.** It is the simplest rule and needs no old API shapes. A Node offline through one new minor version could then not even report until it was reinstalled.
- **The same major and any older minor, by strict semantic versioning.** Every change to the API would have to stay compatible for the whole major, and before `1.0` it gives no window at all.
- **A window that also accepts a newer CLI.** Each request would need a minimum Hub version, and the CLI would have to find out which requests the Hub supports. An Agent is newer than the Hub only after the Hub is put back, until the Agent is brought down to it, so it would serve mainly a CLI installed by hand.
- **One window of one or three minors.** One minor fails a Node offline through two new versions. Three keeps more old API shapes for the rare Node left offline that long, which the update steps bring back anyway.
- **Only reinstalling over SSH, or only an operator, to bring an Agent outside the window back.** SSH alone fails a Node whose SSH access broke while its Agent still runs, and an operator alone makes every long absence a manual repair.
- **Letting the runs an Agent holds finish before it is updated.** A run waiting for the Hub to check a barrier would wait for a call the Hub makes only after the update, and the statuses of an Agent outside the window would never be accepted.
- **Settling the version once per connection.** A long connection can outlast an update of the Hub, and the check would depend on connection state.
- **No formula version on an operation.** A planning error or a stale report from the Agent would carry out the wrong version of a formula without any sign.
- **An Agent carrying out an operation with any formula version at or above the one named.** Every formula would then have to accept the inputs of each of its earlier versions.

## Consequences

- A new version of handspike keeps serving every request, field, and call that a caller inside its window still uses. A change that breaks a caller inside the window needs a new major.
- The update call's shape, the `Handspike-Version` header, and the 426 answer are a contract with every past and future version. Changing one needs a new path beside the old, which the old path keeps serving. The form in which an Agent keeps its credentials and its undelivered statuses is read by every version, so it changes only by adding to it.
- Updating the Hub stops the runs its Agents hold, and the Hub plans their unfinished operations again.
- The Hub holds the Agent's and the CLI's binaries for every operating system and architecture in the fleet, at its own version.
- Every request and call is answered with the receiver's version before its credential is checked, so whoever can reach an API at its address learns the version.
- A newer CLI installed by hand works with nothing until the Hub is updated, and the Hub replaces it with its own version once the Agent reports it.
- An Agent inside the window still waits for its update before any run reaches it, so the window covers its reports and statuses, and its return after being offline, not new work.
- Putting the Hub back further than its Agents' local state can be read leaves a gap in those Nodes' history, which the Hub records.
- Every Node takes a new version as soon as the Hub can reach it, so a build that breaks the Agent reaches the whole fleet. Until updates roll out in stages, putting the Hub back, and step 2, are the way back.
- How the Hub itself is updated, and whether a fleet can pin the Hub's version ([ADR-0037](0037-a-pinned-version-moves-only-through-a-released-change.md)), is decided when the Hub's command line is built.

## Changelog

- 2026-11-30: The update call's shape, when the Agent answers, how the Hub tells the Agent a step started from the one before it, and where the bound on each step lives are settled in [ADR-0041](0041-the-update-call-answers-at-once-and-a-step-succeeds-on-a-report-naming-its-attempt.md). How an Agent keeps accepting an earlier Hub's credential form, and how the Hub confirms the Agent accepts its credential after a step, remain with the authentication record.
- 2026-11-30: "The step fails when the Agent refuses the call" has two exceptions, from [ADR-0041](0041-the-update-call-answers-at-once-and-a-step-succeeds-on-a-report-naming-its-attempt.md): after a `not_at_version` refusal the Hub makes one more call within the same step and bound, carrying every binary, and after an `update_under_way` refusal it calls again within the bound. A call that gets no answer, such as on a lost connection, may also be made again within the bound.
- 2026-11-30: A report "made after the step's call took effect" is one whose completed attempts include the step's attempt identity, which the Agent records only once the attempt has completed, from [ADR-0041](0041-the-update-call-answers-at-once-and-a-step-succeeds-on-a-report-naming-its-attempt.md). An answer that nothing differs records the attempt at once, so the step still succeeds on the next report, not on the answer, and only once the Hub has confirmed the Agent accepts its credential.
- 2026-11-30: "Only a report from the Agent the step started counts" is proved by the step's attempt identity, not by the process, from [ADR-0041](0041-the-update-call-answers-at-once-and-a-step-succeeds-on-a-report-naming-its-attempt.md): a later process of the same step, such as one started again after a crash, that reports the attempt counts.
- 2026-11-30: Step 1's "binaries for the Node's operating system and architecture" are narrowed by [ADR-0041](0041-the-update-call-answers-at-once-and-a-step-succeeds-on-a-report-naming-its-attempt.md) to binaries for one build target, which can also name the C library or the CPU level, such as `linux-x64-musl`, and a binary whose program is already at the Hub's version may be left out.
- 2026-11-30: Step 3 has no attempt identity, so no report can end it, from [ADR-0041](0041-the-update-call-answers-at-once-and-a-step-succeeds-on-a-report-naming-its-attempt.md). It ends when an operator asks the Hub to try again or when the Hub's version changes, never on a report alone, since a Node can report the Hub's version while its steps failed on its credential: the Hub then runs step 1 with a new attempt, which a Node already at the version answers as current, and the step succeeds on the next report.
- 2026-12-01: How an Agent keeps accepting the credential form an earlier Hub presents, and how the Hub confirms that the Agent accepts its credential after a step, are settled in [ADR-0042](0042-bearer-credentials-and-the-hub-pairs-and-revokes-a-node.md): credential forms only add, the update call keeps accepting every form an earlier version accepted there, and a 200 from the Agent's status call confirms the credential.
- 2026-12-01: The Hub starts no step for a revoked Node until it is paired again, and pairing brings it to the Hub's version first ([ADR-0042](0042-bearer-credentials-and-the-hub-pairs-and-revokes-a-node.md)). Health answers outside the version check, since a supervisor, the test rig, and an operator with curl send no `Handspike-Version` header; it reveals only the program and its version, which the 426 answer already reveals.
