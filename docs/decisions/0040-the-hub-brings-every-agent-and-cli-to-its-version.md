---
type: adr
title: "ADR-0040 - The Hub brings every Agent and CLI to its own version, and serves them two minor versions back"
description: "The CLI, the Hub, and the Agent share one handspike version. The Hub accepts an Agent or a CLI up to two minor versions older than itself, refuses any other, and brings each Node's Agent and CLI to its own version: through an update call whose shape never changes, then by reinstalling the Agent over SSH, then by an operator. An operation names its formula's version, and the Agent carries it out only with that exact version."
status: proposed
created: 2026-11-30
modified: 2026-11-30
---

# ADR-0040 - The Hub brings every Agent and CLI to its own version, and serves them two minor versions back

## Context

Handspike is three programs that talk over HTTP: the CLI asks the Hub, and the Hub and each Agent call each other ([ADR-0014](0014-the-cli-is-a-remote-control-for-the-hub.md)). They are installed at different times on different machines, so at any moment they can run different versions. [ADR-0014](0014-the-cli-is-a-remote-control-for-the-hub.md) leaves the API needing a compatibility rule. A Node can be offline through several new versions of handspike, such as a laptop left closed. An operator can also install a CLI by hand that is newer than the Hub.

Formulas have versions of their own. An Agent reports the formulas it holds and their versions, and the Hub sends an operation only to an Agent that holds its formula ([ADR-0031](0031-the-hub-plans-and-pushes-runs-of-operations.md), [ADR-0032](0032-operations-are-carried-out-by-formulas.md)). An operation names its formula but not that formula's version. An Agent checks an operation's inputs with its formula's schema, which drops a key it does not know. An Agent with an older version of a formula could then carry out an operation planned for a newer one, without a field it was meant to read.

## Decision

**One version.** The CLI, the Hub, and the Agent are built from one commit and carry one handspike version, written as `major.minor.patch` in semantic versioning. A new version of handspike includes all three programs.

**The Hub brings each Node to its own version.** An operator updates the Hub, through the Hub's own command line ([ADR-0014](0014-the-cli-is-a-remote-control-for-the-hub.md)). The Hub then brings every Node's Agent and CLI to the Hub's version, downward as well as upward, so that a Hub put back to an earlier version also takes its Nodes back with it. An Agent that is not at the Hub's version receives no run, and no formula bundle, until it has been brought to it. A run it already holds finishes first, and its status reports are accepted ([ADR-0031](0031-the-hub-plans-and-pushes-runs-of-operations.md)). A Node offline through a new version is brought to it when it next checks in. Until its Agent and CLI are at the Hub's version, the Node is behind, and the reason names the version it waits for.

**The Hub accepts a caller up to two minor versions older.** A Hub at version `M.m` accepts calls from an Agent or a CLI at the same major `M` and a minor from `m - 2` to `m`, at any patch. It refuses a caller at a newer minor, at another major, or more than two minors back. The rule counts `0.x` minors the same way from the first version, so a Hub at `0.5` accepts `0.3` to `0.5`. A prerelease, such as `0.6.0-rc.1`, counts as its `major.minor`.

Inside the window the API only grows. A request field a new version adds is optional, so an older caller can omit it. A request field, a response field, or a call is removed only after it has been marked deprecated for two minor versions. A receiver of a request rejects a field it does not know. A reader of a response ignores one.

The Hub calls an Agent at an older version only through the update call below. Every other call to that Agent waits until it is at the Hub's version. An Agent therefore accepts the update call from a Hub at any version, and every other call only from a Hub at its own version.

**Each call states its version, and the check comes first.** Every request between the three programs carries a `Handspike-Version` header, giving the sender's program and version, such as `cli/0.6.0`. The receiver checks the header before it checks the caller's credential. The header's name and the format of its value never change.

A refused call is answered with HTTP status 426 (Upgrade Required) and a body that never changes in shape:

| Field | Holds |
|---|---|
| `code` | `version_unsupported` |
| `sender` | The caller's program and version, from its header, or none when the header was missing |
| `receiver` | The receiver's program and version |
| `accepted` | The range the receiver accepts, such as `0.3` to `0.5` |
| `remedy` | One sentence on what to do |

Any version of the CLI can read the answer of any version of the Hub. A CLI at `0.6.0` that asks a Hub at `0.5.2` is answered 426 and prints the answer: the CLI is handspike 0.6.0, the Hub runs 0.5.2 and accepts CLIs from 0.3 to 0.5, so either update the Hub or install handspike 0.5 on this Node. When the Hub refuses an Agent, it also records the Node as behind and starts bringing it to the Hub's version.

**An Agent is brought to the Hub's version in three steps,** each tried only when the one before it fails.

1. **The update call.** The Hub calls the Agent's update call. Its shape never changes in any version: its path, its request, its answer, and how it checks the Hub's credential. Its request carries the version, the Agent's binary for the Node's operating system and architecture, and the binary's SHA-256. The Agent checks the hash, places the binary beside its own, renames it into place, and restarts. The step succeeds when the Agent next reports at the Hub's version, within a time the Hub sets.
2. **Reinstall over SSH.** The Hub reinstalls the Agent over its own key, as it installed it when it made the machine a Node ([ADR-0033](0033-the-hub-makes-a-machine-a-node-over-ssh.md)). The Agent's local state, its credentials, and the runs it holds stay in place.
3. **An operator.** When both fail, the Node stays behind, and the reason names both failures. An operator recovers the Node, through SSH or the machine's console.

The update call is the only way an Agent is brought to another version, whether or not it is in the window. A Node's CLI is then brought to the Hub's version by the Agent, as an ordinary operation in the next run.

An Agent's local state, such as its state-shift log, is kept across a change of version, so what it recorded while it was away is still replayed when it returns.

**An operation names its formula's version.** The Hub puts the version of the formula it planned against in each operation, beside the formula's name. The Agent carries out the operation only when it holds that exact formula and version. When it does not, the operation fails, and its detail names both versions. The Hub's planning, against the formulas the Agent reports, remains the guard that keeps such an operation from being sent ([ADR-0031](0031-the-hub-plans-and-pushes-runs-of-operations.md)). The check on the Agent catches what planning missed.

A formula's inputs schema rejects a key it does not know, rather than dropping it, so inputs meant for another version of a formula never run with a field missing.

## Considered options

- **Each program with its own version, and an API version that alone decides compatibility.** It pays off only when the programs are published on separate schedules, and they are built from one commit.
- **Each program updating itself from published versions.** Any program could then be ahead of any other, and the rule would have to cover every direction.
- **Operators updating each program by hand.** Nothing would bound how far apart the versions drift, or in which order.
- **The same `major.minor` only, any patch.** It is the simplest rule and needs no old API shapes. A Node offline through one new minor version could then not even report until it was reinstalled.
- **The same major and any older minor, by strict semantic versioning.** Every change to the API would have to stay compatible for the whole major, and before `1.0` it gives no window at all.
- **A window that also accepts a newer CLI.** Each request would need a minimum Hub version, and the CLI would have to find out which requests the Hub supports. A newer Agent cannot arise, because only the Hub installs Agents, so it would serve only a CLI installed by hand.
- **One window of one or three minors.** One minor fails a Node offline through two new versions. Three keeps more old API shapes for the rare Node left offline that long, which the update steps bring back anyway.
- **Only reinstalling over SSH, or only an operator, to bring an Agent outside the window back.** SSH alone fails a Node whose SSH access broke while its Agent still runs, and an operator alone makes every long absence a manual repair.
- **Settling the version once per connection.** A long connection can outlast an update of the Hub, and the check would depend on connection state.
- **No formula version on an operation.** A planning error or a stale report from the Agent would carry out the wrong version of a formula without any sign.
- **An Agent carrying out an operation with any formula version at or above the one named.** Every formula would then have to accept the inputs of each of its earlier versions.

## Consequences

- A new version of handspike keeps every request, response, and call of the two minor versions before it, deprecated or not. A breaking change to the API needs a new major.
- The update call, the `Handspike-Version` header, and the 426 answer are a contract with every past and future version. Changing any of them needs a new path beside the old, which the old path keeps serving.
- The Hub holds an Agent binary for every operating system and architecture in the fleet, at its own version.
- Every call is answered with the receiver's version before its credential is checked. The APIs are served only at the Node's identity on the tailnet ([ADR-0033](0033-the-hub-makes-a-machine-a-node-over-ssh.md)), so only a machine on the tailnet learns the version.
- A newer CLI installed by hand works with nothing until the Hub is updated, and the Hub replaces it with its own version in the Node's next run.
- An Agent within the window still waits for its update before any run reaches it, so the window covers its reports, its status reports, and its return after being offline, not new work.
- A change to the layout of the Agent's local state stays readable by the two minor versions before it, the same window as the API, so an Agent brought down to an earlier version keeps what it recorded.
- How the Hub itself is updated, and whether a fleet can pin the Hub's version ([ADR-0037](0037-a-pinned-version-moves-only-through-a-released-change.md)), is decided when the Hub's command line is built.
