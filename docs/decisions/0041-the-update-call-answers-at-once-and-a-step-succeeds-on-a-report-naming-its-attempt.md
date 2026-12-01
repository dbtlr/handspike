---
type: adr
title: "ADR-0041 - The update call answers at once, and a step succeeds on a report naming its attempt"
description: "The Agent's update call checks the version, the build target, the binaries, and the credential, stages what differs, and answers at once: accepted, already current, or refused with a reason. The Hub gives each attempt at a step a random attempt identity, which the call carries or a reinstall writes into the Agent's state. Once the Agent has completed the attempt, every report names it, and a step succeeds only on a report inside the Hub's bound that names its attempt and both programs at the Hub's version."
status: proposed
created: 2026-11-30
modified: 2026-11-30
---

# ADR-0041 - The update call answers at once, and a step succeeds on a report naming its attempt

## Context

[ADR-0040](0040-the-hub-brings-every-agent-and-cli-to-its-version.md) has the Hub bring each Node's Agent and CLI to its own version, first through the Agent's update call, then by reinstalling the Agent over SSH. It fixes the call's rules: it carries the version, both binaries, and their SHA-256 hashes; the Agent lets its current operation finish, ends its runs, puts the binaries in place, and restarts; and a step succeeds only on a report, made after the step took effect, naming both programs at the Hub's version. It leaves the call's shape, when the Agent answers, how the Hub tells a report the step produced from one made before it, and the bound on each step to be settled with the Agent service that first serves the call.

The call is the one contract every version of the Hub and the Agent shares, so its shape can never change. The Agent restarts in the middle of it, so the process that receives the call is not the one that runs afterwards, and a report can arrive late, from a process that ran before.

## Decision

**Each attempt at a step has an attempt identity.** The Hub picks a random attempt identity each time it starts an attempt at step 1 or step 2 of [ADR-0040](0040-the-hub-brings-every-agent-and-cli-to-its-version.md), and holds it until the attempt ends. The Agent keeps the attempt it is to complete, and the last attempt it completed, in its update record: a file in its state folder that every version reads, that no version moves aside, and whose form changes only by adding, like its credentials ([ADR-0040](0040-the-hub-brings-every-agent-and-cli-to-its-version.md)).

- In step 1, the update call carries the attempt identity, and the Agent records it with the set it stages.
- In step 2, after placing the binaries and before starting the service, the Hub runs the newly installed Agent binary, as the managed account, to record the attempt identity. That command is at the Hub's own version, so it is not part of the frozen shape.
- When an Agent starts, or puts a CLI alone in place, and finds an attempt recorded whose version it and the installed CLI are both at, it records that attempt as completed. An attempt whose version they are not at is discarded with its staged set, since a crash left it unplaced.
- Every report names the last attempt the Agent completed.

**A step succeeds on a report naming its attempt.** The step succeeds when, inside its bound, the Hub receives a report naming the step's attempt identity and both the Agent and the CLI at the Hub's version. Every other report, whether late, naming another attempt or none, or naming another version, is recorded as the Node's state like any other report and does not make the step succeed.

Every Agent process also picks a random instance identity at start and sends it with every report and every answer to the update call. It tells two processes apart for diagnostics, but no success rests on it. It does not order reports: a report delayed from the process that ran before a restart carries an identity that differs from the one that took the call, just as a report from the started process does. It cannot show that a CLI placed without a restart is in place, since the same process reports before and after. And a reinstall over SSH has no call, so no instance to compare against. An attempt identity is recorded only once the attempt has completed, so a report naming it was made after the step took effect.

**The update call is served at `/api/v1/update` and answers at once.** The Agent accepts it from the Hub at any version ([ADR-0040](0040-the-hub-brings-every-agent-and-cli-to-its-version.md)). It checks the call, stages what differs, and answers before it puts anything in place, with one of three outcomes:

| Outcome | HTTP status | Means |
|---|---|---|
| `accepted` | 202 | Every binary checked out, and those whose program is not at the version are staged. The answer repeats the attempt and the version and lists the staged binaries: at least one, each once. The Agent restarts exactly when the Agent's own binary is staged. |
| `current` | 200 | The running Agent, the installed Agent binary, and the installed CLI are all at the version, and no other set is staged. The Agent records the attempt as completed at once, and the answer repeats the attempt and the version. |
| `refused` | 422 | The call changed nothing. The answer gives a reason code and one sentence. |

The Hub decides by the outcome, never by the HTTP status. An `accepted` or `current` answer whose attempt or version differs from the request's is no answer. Every answer names the instance that gave it. A missing or malformed `Handspike-Version` header is still answered 426 ([ADR-0040](0040-the-hub-brings-every-agent-and-cli-to-its-version.md)), and a refused credential with the answer of the authentication record, neither in this shape.

A `current` answer does not end the step. The step still succeeds only on the next report naming its attempt, which also shows the Agent accepts the Hub's credential on its calls, as [ADR-0040](0040-the-hub-brings-every-agent-and-cli-to-its-version.md) requires.

After answering `accepted`, the Agent carries out the rest as [ADR-0040](0040-the-hub-brings-every-agent-and-cli-to-its-version.md) says: it lets the operation it is working on finish, ends the runs it holds, puts the staged binaries in place, and restarts; when only the CLI is staged, it puts the CLI in place, records the attempt completed, and neither restarts nor ends its runs.

**A new call replaces a staged set.** A call that arrives while a set is staged and not yet being placed discards that set, and its attempt identity supersedes the earlier one; the Agent then answers it as if nothing were staged. So `current` is never answered while a different set waits to be placed, and no set the Hub has stopped asking for is ever placed. A call that arrives while the Agent is putting a set in place or restarting is refused with `update_under_way`. The Hub calls again within the step's bound; that refusal does not fail the step.

**What differs is decided by version.** A binary differs when its program is not at the call's version, never by comparing bytes. A listed binary whose program is already at the version is checked and not staged.

**The request is a manifest and the binaries.** The call is `POST`, with a `multipart/form-data` body. The first part is named `manifest`: a text part with no filename, holding JSON in UTF-8. A receiver also accepts the manifest as a file part; a sender always sends text. Then comes one part per binary the manifest lists, named `agent` or `cli` for its program, with a filename. The manifest holds:

| Field | Holds |
|---|---|
| `attempt` | The attempt identity |
| `version` | The version to bring the Node to: the Hub's own |
| `target` | The build target the binaries were built for, named as handspike's compile targets are, such as `linux-x64`, `linux-x64-musl`, `linux-x64-baseline`, or `darwin-arm64` |
| `binaries` | For each binary carried, its SHA-256 and its size |

The Agent's own build target is fixed when it is built, as the platform part of its release asset's name. The Agent refuses the call with:

- `malformed`, for a part with another name, a missing or repeated part, a binary part the manifest does not list or a listed binary with no part, a manifest that does not parse, or an unknown manifest field;
- `version_mismatch`, when the manifest's version is not the version the `Handspike-Version` header names;
- `wrong_platform`, when the target is not the Agent's own, whether or not the Agent knows the target's name, or when the Agent was not built for a release target;
- `hash_mismatch`, when a binary does not match its size or hash;
- `not_at_version`, as below;
- `staging_failed`, when it cannot stage a binary;
- `update_under_way`, as above.

The caller's credential travels in a header, not in the body, so the authentication record can settle its form, and how an Agent keeps accepting the form an earlier Hub presents, without touching this shape.

**A binary already at the version may be left out.** The manifest may omit the Agent or the CLI when the Hub holds it to be at the version already. The Agent then checks that its installed copy is at that version, and refuses the call with `not_at_version` when it is not. The Hub then makes one more call within the same step and bound, with the same attempt identity, carrying every binary.

**Anything else is no answer.** A lost connection, a timeout, a 5xx, a 404 from an Agent built before the call existed, and a body that does not parse as an answer are all no answer. The Hub may call again within the bound with the same attempt identity, and a report naming that attempt still makes the step succeed. When the bound passes without one, the step fails.

**The bound lives on the Hub.** Each of the first two steps has a bound: a duration in the Hub's settings, with a default, measured on the Hub's monotonic clock from the moment the Hub starts the attempt. The bound covers the whole step: the calls, the operation the Agent lets finish, placing and restarting, and the first report after. The Agent never learns the bound and never acts on it. When the bound passes without a report naming the attempt, the step has failed, and the Hub moves to the next step.

**The shape never changes.** The method, the path, the encoding, the part names, the manifest's fields, and the three answers are fixed from the first version that serves the call. No field is ever added to the request, so the Agent rejects any key it does not know. A reader of an answer ignores a field it does not know and takes any string as a refusal's reason, so an Agent may give a new reason code without changing the shape.

## Considered options

- **Telling the Agent before and after the restart apart by its instance identity alone.** A report delayed from the process before the restart passes as one from the process after, a CLI placed without a restart is proved by a report made before the call, and a reinstall over SSH has no call to compare against.
- **Answering after the restart.** The process that received the call does not survive it, so the answer would have to come from a process that never saw the request, over a connection held open across a restart.
- **The Hub polling health for the new version.** Health sits outside the credential check, so a health answer cannot show that the Agent accepts the Hub's credential, and a stale process could answer between placing and restarting.
- **Telling processes apart by a start time or a process ID.** A clock can step back, and a process ID is reused.
- **Ending the step on a `current` answer.** It is quicker, but it would succeed without a report, so without showing that the Agent accepts the Hub's credential on its calls.
- **Telling the Agent the bound.** The Agent could give up on its own, but the Hub moves to the next step on its own clock anyway, and two clocks deciding one step can disagree.
- **Naming the platform by operating system and architecture.** Two fields cannot name a musl or a baseline build, and a frozen manifest cannot gain a third.
- **A JSON body with the binaries in base64.** Each binary grows by a third, and the whole body must be read before the manifest can be checked.
- **A manifest naming where the Agent fetches the binaries from the Hub.** The Agent would call the Hub inside the call, and the fetch path would be a second shape that never changes.
- **Requiring both binaries on every call.** A call to bring only the CLI back would carry the Agent's binary for nothing, and a Hub that already knows the Agent is at its version has no reason to send it.

## Consequences

- Every report names the last attempt the Agent completed and the instance that sent it. The report's schema is settled with the report protocol.
- The Hub holds the attempt identity of each step under way, and the Agent holds the attempt it is to complete in a file every version reads.
- The Agent needs room to stage both binaries beside the installed ones while an update is under way.
- A Hub whose records say a binary is current, when it is not, learns so from `not_at_version` and sends it within the same step.
- A step's bound must outlast the longest operation an Agent lets finish, or step 2 stops that operation; the default is chosen with the Hub's steps.
- Where the Agent finds its installed CLI, and how it reads that CLI's version, is settled with the update call's implementation.
