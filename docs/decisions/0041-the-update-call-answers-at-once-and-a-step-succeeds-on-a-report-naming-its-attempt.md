---
type: adr
title: "ADR-0041 - The update call answers at once, and a step succeeds on a report naming its attempt"
description: "The Agent's update call checks the credential, the version, the build target, and the binaries, stages what differs, and answers at once: accepted, already current, or refused with a reason. The Hub gives each attempt at a step a random attempt identity, which the call carries or a reinstall writes into the Agent's state. Once the Agent has completed the attempt, every report names it, and a step succeeds only on a report inside the Hub's bound that names its attempt and both programs at the Hub's version, once the Hub has confirmed the Agent accepts its credential."
status: accepted
created: 2026-11-30
modified: 2026-12-14
---

# ADR-0041 - The update call answers at once, and a step succeeds on a report naming its attempt

## Context

[ADR-0040](0040-the-hub-brings-every-agent-and-cli-to-its-version.md) has the Hub bring each Node's Agent and CLI to its own version, first through the Agent's update call, then by reinstalling the Agent over SSH. It fixes the call's rules: it carries the version, both binaries, and their SHA-256 hashes; the Agent lets its current operation finish, ends its runs, puts the binaries in place, and restarts; and a step succeeds only on a report, made after the step took effect, naming both programs at the Hub's version. It leaves the call's shape, when the Agent answers, how the Hub tells a report the step produced from one made before it, and the bound on each step to be settled with the Agent service that first serves the call.

The call is the one contract every version of the Hub and the Agent shares, so its shape can never change. The Agent restarts in the middle of it, so the process that receives the call is not the one that runs afterwards, and a report can arrive late, from a process that ran before.

## Decision

**Each attempt at a step has an attempt identity.** The Hub picks a random attempt identity each time it starts an attempt at step 1 or step 2 of [ADR-0040](0040-the-hub-brings-every-agent-and-cli-to-its-version.md), and holds it until the attempt ends. The Agent keeps them in its update record, a file in its state folder that every version reads and none moves aside. The record's shape is closed and never changes: `expected`, the attempt the Agent is to complete with its version, and `completed`, the identities of the eight attempts it completed most recently, newest first. Completing an attempt puts it first, and an attempt leaves the list only when later ones push it past the eighth place. Every report names an attempt for as long as it stays in `completed`. A reader takes an `expected` it cannot read as absent, a `completed` it cannot read as an empty list, and a record it cannot read at all as absent, and writes it afresh; an unreadable record never stops the Agent. The record is written whole, as the credential store is, so a power loss leaves the old record or the new one.

- In step 1, the update call carries the attempt identity, and the Agent records it as `expected` with the set it stages.
- In step 2, after placing the binaries and before starting the service, the Hub runs the newly installed Agent binary, as the managed account, to record the attempt identity as `expected`. That command is at the Hub's own version, so it is not part of the frozen shape.
- When an Agent starts, or puts a CLI alone in place, and finds an expected attempt whose version the Agent and the CLI are both at, it records that attempt as completed. An attempt whose version they are not at is discarded with its staged set, since a crash left it unplaced.
- Once the Agent records an attempt as completed, it reports promptly, without waiting for its schedule. Every report names the whole `completed` list, so it names an attempt while the attempt is in it. The report flow is settled with the report protocol.

**What is at a version.** The Agent is at a version only when both the running Agent and its installed binary are; the CLI is at a version when the installed CLI is. Whether a program differs is decided by version, never by comparing bytes.

**A step succeeds on a report naming its attempt, once the Hub's credential is accepted.** Step 1 or step 2 succeeds when, inside its bound, the Hub has a report whose completed attempts include the step's attempt identity and that names both the Agent and the CLI at the Hub's version, and the Hub has confirmed that the Agent accepts its credential on its calls, as [ADR-0040](0040-the-hub-brings-every-agent-and-cli-to-its-version.md) requires. A report shows the Agent reaches the Hub, not that the Agent accepts the Hub; how the Hub confirms that is settled with the authentication record. Every other report, whether late, naming other attempts or none, or naming another version, is recorded as the Node's state like any other report and does not make the step succeed.

The report names a list rather than the last attempt alone because two attempts can complete out of order: a retry of step 1's call that arrives late, after step 2 has completed, completes too, and must not hide step 2's attempt.

**Step 3 ends when the Hub starts step 1 again.** Step 3 has no attempt, so no report names one. It ends, and the Hub runs step 1 with a new attempt, when an operator asks the Hub to try again or when the Hub's version changes. A report alone never ends it: a Node can report both programs at the Hub's version while its steps failed for another reason, such as its credential, and ending step 3 on that report would run the steps again without end. A Node already at the version answers the new call `current`, and the step succeeds on the next report, as any step 1 does.

Every Agent process also picks a random instance identity at start and sends it with every report and every answer to the update call. It tells two processes apart for diagnostics, but no success rests on it. It does not order reports: a report delayed from the process that ran before a restart carries an identity that differs from the one that took the call, just as a report from the started process does. It cannot show that a CLI placed without a restart is in place, since the same process reports before and after. And a reinstall over SSH has no call, so no instance to compare against. An attempt identity is recorded only once the attempt has completed, so a report naming it was made after the step took effect.

**The update call is served at `/api/v1/update` and answers at once.** The Agent accepts it from the Hub at any version ([ADR-0040](0040-the-hub-brings-every-agent-and-cli-to-its-version.md)). It checks the call, stages what differs, and answers before it puts anything in place, with one of three outcomes:

| Outcome | HTTP status | Means |
|---|---|---|
| `accepted` | 202 | Every binary checked out, and those whose program is not at the version are staged, superseding any set staged earlier and its attempt. The answer repeats the attempt and the version and lists the staged binaries: at least one, each once. The Agent restarts exactly when the Agent's own binary is staged. |
| `current` | 200 | The Agent and the CLI are both at the version. The Agent discards any set staged earlier, records the attempt as completed at once, and reports promptly. The answer repeats the attempt and the version. |
| `refused` | 422 | The call staged nothing. The answer gives a reason code and one sentence. |

Only these three statuses carry an answer. The Hub reads the outcome from their body and decides by it, not by which of the three came. Any other status, a 5xx included, is no answer, whatever its body holds, except the two refusals below. An `accepted` or `current` answer whose attempt or version differs from the request's is no answer. Every answer names the instance that gave it. A missing or malformed `Handspike-Version` header is still answered 426 ([ADR-0040](0040-the-hub-brings-every-agent-and-cli-to-its-version.md)), and a refused credential with the answer of the authentication record, neither in this shape. Both are refusals, so either fails step 1 at once, as [ADR-0040](0040-the-hub-brings-every-agent-and-cli-to-its-version.md) says.

After answering `accepted`, the Agent carries out the rest as [ADR-0040](0040-the-hub-brings-every-agent-and-cli-to-its-version.md) says: it lets the operation it is working on finish, ends the runs it holds, puts the staged binaries in place, and restarts; when only the CLI is staged, it puts the CLI in place, records the attempt completed, reports promptly, and neither restarts nor ends its runs.

**The Agent checks a call in a fixed order,** and the first check that fails gives the answer:

1. The `Handspike-Version` header, answered 426. The step fails.
2. The credential, answered as the authentication record says. The step fails.
3. The manifest, the body's first part: `malformed` when it is not there or does not parse.
4. `version_mismatch`, when the manifest's version is not the version the header names.
5. `update_under_way`, when the Agent is putting a set in place or restarting. The Hub calls again within the step's bound; that refusal does not fail the step.
6. A set staged for a different version is now discarded with its attempt, because the Hub has moved on. This is the only change a call makes before it is accepted.
7. `current`, when the Agent and the CLI are both at the version, whatever the target and the binaries. The Agent reads the binary parts within the manifest's bound and discards them, without checking their hash or writing them. A part out of place, a manifest or framing past its limit, and a binary part longer than its declared size are still `malformed`, since the body cannot be read past them.
8. `wrong_platform`, when the target is not the Agent's own.
9. The binaries, as the body is read: `malformed` for a part out of place, `hash_mismatch`, `not_at_version`, and `staging_failed`.

So the target and the binaries are checked only when something would be staged.

A refused call stages nothing. The binaries it carries are written apart from any staged set, and become the staged set only when the call is accepted. A set staged earlier for the same version is never discarded by a refused call, and its attempt stays valid. A same-version call answered `accepted` or `current` supersedes it.

**The request is a manifest and the binaries.** The call is `POST`, with a `multipart/form-data` body. The first part is named `manifest`: a text part with no filename, holding JSON in UTF-8. A receiver also accepts the manifest as a file part, and ignores its `Content-Type` and any charset that names; a sender always sends text. Then comes one part per binary the manifest lists, named `agent` or `cli` for its program, with a filename. A receiver ignores a binary part's `Content-Type`. The manifest holds:

| Field | Holds |
|---|---|
| `attempt` | The attempt identity |
| `version` | The version to bring the Node to: the Hub's own |
| `target` | The build target the binaries were built for, named as handspike's compile targets are, such as `linux-x64`, `linux-x64-musl`, `linux-x64-baseline`, or `darwin-arm64` |
| `binaries` | For each binary carried, its SHA-256 and its size, at most 4 GiB |

The Agent's own build target is fixed when it is built, as the platform part of its release asset's name. The Agent refuses the call with:

- `malformed`, when the first part is not the manifest, for a part with another name, a missing or repeated part, a binary part without a filename, a binary part the manifest does not list or a listed binary with no part, a manifest that does not parse, an unknown manifest field, a binary's size above 4 GiB, or a manifest or framing past its limit;
- `version_mismatch`, when the manifest's version is not the version the `Handspike-Version` header names;
- `update_under_way`, as above;
- `wrong_platform`, when the target is not the Agent's own, whether or not the Agent knows the target's name, or when the Agent was not built for a release target;
- `hash_mismatch`, when a listed binary does not match its size or hash, on any call that is not `current`, whether or not that binary would be staged;
- `not_at_version`, as below;
- `staging_failed`, when it cannot stage a binary, such as on a full disk.

**The manifest bounds the body.** The Agent reads the body as it arrives and writes each binary to disk as its bytes come, never holding the body whole. It reads at most 64 KiB for the manifest, each binary's declared size for its part, and 64 KiB for the framing, the boundaries and every part's headers together. A binary's declared size is at most 4 GiB, so the body is at most 8 GiB and 128 KiB, inside the transport's cap, which the Agent sets to the largest safe integer of bytes. A binary part longer than its size is `hash_mismatch` on a call that is not `current` and `malformed` under `current`; a manifest or framing past its limit is `malformed`. A binary within the limit is staged while the disk has room.

The caller's credential travels in a header, not in the body, so the authentication record can settle its form, and how an Agent keeps accepting the form an earlier Hub presents, without touching this shape.

**A binary already at the version may be left out.** The manifest may omit the Agent or the CLI when the Hub holds it to be at the version already. A carried Agent binary is staged whenever the Agent is not at the version, and an omitted one is refused with `not_at_version` whenever the Agent is not at the version; the same holds for the CLI. When the other program differs, a listed binary whose program is already at the version is checked and not staged; when neither differs, the call is `current` and no binary is checked. After `not_at_version`, the Hub makes one more call within the same step and bound, with the same attempt identity, carrying every binary.

**Anything else is no answer.** Apart from the 426 answer and the credential refusal, which fail the step at once, a lost connection, a timeout, a status other than 200, 202, or 422, a 404 from an Agent built before the call existed, and a body that does not parse as an answer are all no answer. The Hub may call again within the bound with the same attempt identity, and a report that meets the rule above, naming that attempt and both programs at the Hub's version, still makes the step succeed once the Hub has confirmed the Agent accepts its credential. When the bound passes without both, the step fails.

**The bound lives on the Hub.** Each of the first two steps has a bound: a duration in the Hub's settings, with a default, measured on the Hub's monotonic clock from the moment the Hub starts the attempt. The bound covers the whole step: the calls, the operation the Agent lets finish, placing and restarting, and the prompt report the Agent makes once it records the attempt as completed. The Agent never learns the bound and never acts on it. When the bound passes without a report that meets the rule above, or with one but without the Hub having confirmed that the Agent accepts its credential, the step has failed, and the Hub moves to the next step.

**The shape never changes.** The method, the path, the encoding, the part names, the manifest's fields, the limits on the manifest, the framing, and a binary's size, the statuses that carry an answer, and the three answers are fixed from the first version that serves the call, and so is the update record's shape. No field is ever added to the request, so the Agent rejects any key it does not know. A reader of an answer ignores a field it does not know and takes any string as a refusal's reason, so an Agent may give a new reason code without changing the shape.

## Considered options

- **Telling the Agent before and after the restart apart by its instance identity alone.** A report delayed from the process before the restart passes as one from the process after, a CLI placed without a restart is proved by a report made before the call, and a reinstall over SSH has no call to compare against.
- **Answering after the restart.** The process that received the call does not survive it, so the answer would have to come from a process that never saw the request, over a connection held open across a restart.
- **The Hub polling health for the new version.** Health sits outside the credential check, so a health answer cannot show that the Agent accepts the Hub's credential, and a stale process could answer between placing and restarting.
- **Telling processes apart by a start time or a process ID.** A clock can step back, and a process ID is reused.
- **Ending the step on a `current` answer.** It is quicker, but it would succeed without a report that the Agent reaches the Hub, and without the Hub confirming that the Agent accepts its credential.
- **Telling the Agent the bound.** The Agent could give up on its own, but the Hub moves to the next step on its own clock anyway, and two clocks deciding one step can disagree.
- **Naming the platform by operating system and architecture.** Two fields cannot name a musl or a baseline build, and a frozen manifest cannot gain a third.
- **A JSON body with the binaries in base64.** Each binary grows by a third, and the whole body must be read before the manifest can be checked.
- **A manifest naming where the Agent fetches the binaries from the Hub.** The Agent would call the Hub inside the call, and the fetch path would be a second shape that never changes.
- **Naming only the last attempt completed in a report.** A late retry of step 1 that completes after step 2 would replace step 2's attempt, and step 2 would fail at its bound although it took effect.
- **An update record that grows by adding keys, like the credential store.** A record whose entries are replaced whole, and whose values a later version could extend, would leave an earlier Agent unable to read what a later one wrote. A closed shape, read leniently, cannot wedge an Agent; losing it costs a step that is tried again.
- **A fixed cap on the body near the binaries' size.** A cap close to today's binaries fails every step 1 for an Agent in the field once the binaries outgrow it, and the shape can never change to raise it. The frozen 4 GiB per binary is far above any build handspike produces.
- **Requiring both binaries on every call.** A call to bring only the CLI back would carry the Agent's binary for nothing, and a Hub that already knows the Agent is at its version has no reason to send it.

## Consequences

- Every report names the attempts the Agent completed most recently and the instance that sent it, and the Agent reports promptly once it completes an attempt. The report's schema and flow are settled with the report protocol.
- The Hub holds the attempt identity of each step under way, and the Agent holds the attempt it is to complete in a file every version reads, whose shape never changes.
- How the Hub confirms after a step that the Agent accepts its credential is settled with the authentication record, and a step cannot succeed until it is.
- The Agent needs room to stage both binaries beside the installed ones while an update is under way, and room for a second set while a same-version call is read beside a set already staged.
- Bun's `Request.formData()` holds the whole body in memory, so the Agent parses the multipart body as a stream itself.
- A Hub whose records say a binary is current, when it is not, learns so from `not_at_version` and sends it within the same step.
- A step's bound must outlast the longest operation an Agent lets finish, or step 2 stops that operation; the default is chosen with the Hub's steps.
- The Agent's own binary is the program that starts alone, as a compiled binary does, and a Node's CLI is the file named `handspike` in the same folder, `~/.local/bin/handspike` in the installed layout. The Agent never looks the CLI up on `PATH`, and handspike edits no shell startup file to put it there. At start the Agent asks both programs for `--version`, and at each check-in it asks the CLI again, so a CLI placed while the Agent runs reaches its next report; each answers within 10 seconds, and counts a program that is missing or states none as at no version. An Agent started through a runtime and a script has no binary of its own, and so reads no CLI.
- A call delayed from a Hub that has since been put back could still bring a Node to the newer version, but putting the Hub back ends its process, so a call still carrying binaries arrives cut short and is refused as `malformed`, and the put-back Hub's own steps bring the Node back down in any case.

## Changelog

- 2026-12-01: The credential refusal of the update call is the 401 answer of [ADR-0042](0042-bearer-credentials-and-the-hub-pairs-and-revokes-a-node.md), and the Hub confirms that the Agent accepts its credential by a 200 from the Agent's status call, from the same record.
- 2026-12-02: The report's schema and flow are settled in [ADR-0043](0043-the-agent-reports-its-state-shift-log-and-the-hub-answers-with-what-it-holds.md): every report carries the whole completed list, the instance identity, and both programs' versions, and the Agent reports at once when it records an attempt as completed.
- 2026-12-09: Where the Agent finds its installed CLI is settled: the file named `handspike` beside the Agent's own binary, as the Consequences say. The Agent's build target is the part of its release asset's name after `handspike-agent-`, which Loom bakes into a compiled release build, and every report names it as the optional `target` of `versions` when it is known.
- 2026-12-09: The Hub's side lands in `apps/hub/src/update/`, so the record is accepted. The Hub streams the call's body as it reads each binary from its builds folder, `<hub state>/builds/<version>/handspike-agent-<target>` and `handspike-<target>`, which `serve --builds` overrides and adoption reads too. It trusts the folder's version and records each file's SHA-256. It learns a Node's target when it connects over SSH, in adoption and in step 2, and from each report that names one, and fails step 1 at once when it knows none, so step 2 learns it. The bounds are `serve --update-call-bound`, 15 minutes by default, and `--reinstall-bound`, 10 minutes. The Hub waits for a report by reading its database, so `handspike-hub node update`, which ends step 3, runs the steps in its own process while the service records the reports. When an `accepted` answer stages the Agent's own binary, the Hub also asks that the report come from another instance than the one that answered; the started process always has one, so this only refuses a report the attempt identity already refuses. Step 2 puts both binaries in place before it stops the service, so a reinstall that cannot place them never stops a working Agent, records the attempt with the `agent.expected-attempt` formula, which runs `expect-attempt`, and starts the service whether or not that formula completed. A stop that fails, or a start of the service that fails, leaves the Agent stopped for the operator.
- 2026-12-14: [ADR-0054](0054-the-hub-calls-an-agent-only-over-the-agent-connection.md) replaces the request of this record: the update call is a call on the Agent connection whose body is the manifest alone, and the Agent downloads each binary from the Hub. The header and credential checks happen at the connection's `hello`. The attempt identity, the update record, the three answers, the order of the checks from the manifest on, and the rule for a step's success stand.
