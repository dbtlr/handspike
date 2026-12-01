---
type: adr
title: "ADR-0041 - The update call answers at once, and a step succeeds on a report from the Agent it started"
description: "The Agent's update call checks the version, the binaries, and the credential, stages what differs, and answers at once: accepted, already current, or refused with a reason. Every Agent process picks a random instance identity and sends it with each report. A step succeeds on a report, inside a bound the Hub holds, from an instance other than the one that accepted the call, naming the Agent and the CLI at the Hub's version."
status: proposed
created: 2026-11-30
modified: 2026-11-30
---

# ADR-0041 - The update call answers at once, and a step succeeds on a report from the Agent it started

## Context

[ADR-0040](0040-the-hub-brings-every-agent-and-cli-to-its-version.md) has the Hub bring each Node's Agent and CLI to its own version, first through the Agent's update call. It fixes the call's rules: it carries the version, both binaries, and their SHA-256 hashes; the Agent lets its current operation finish, ends its runs, puts the binaries in place, and restarts; and a step succeeds only on a report, made after the call took effect, from the Agent the step started. It leaves the call's shape, when the Agent answers, how the Hub tells the started Agent from the one before it, and the bound on each step to be settled with the Agent service that first serves the call.

The call is the one contract every version of the Hub and the Agent shares, so its shape can never change. The Agent restarts in the middle of it, so the process that receives the call is not the one that runs afterwards.

## Decision

**The update call is served at `/api/v1/update` and answers at once.** The Agent accepts it from the Hub at any version ([ADR-0040](0040-the-hub-brings-every-agent-and-cli-to-its-version.md)). It checks the call, stages the binaries that differ, and answers before it puts anything in place, with one of three outcomes:

| Outcome | HTTP status | Means |
|---|---|---|
| `accepted` | 202 | Every binary checked out and the ones that differ are staged. The answer names the instance that took the call, the version, the binaries staged, and whether placing them restarts the Agent. |
| `current` | 200 | The Agent and the CLI are both at the version already. Nothing changed. |
| `refused` | 422 | The call changed nothing. The answer gives a reason code and one sentence. |

The Hub decides by the outcome, never by the HTTP status. A missing or malformed `Handspike-Version` header is still answered 426 ([ADR-0040](0040-the-hub-brings-every-agent-and-cli-to-its-version.md)), and a refused credential with the answer of the authentication record, neither in this shape. Every answer names the instance that gave it.

After answering `accepted`, the Agent carries out the rest as [ADR-0040](0040-the-hub-brings-every-agent-and-cli-to-its-version.md) says: it lets the operation it is working on finish, ends the runs it holds, puts the staged binaries in place, and restarts; when only the CLI is staged, it puts the CLI in place and neither restarts nor ends its runs. Staged binaries that a crash leaves unplaced are discarded at the next start.

**The request is a manifest and the binaries.** The body is `multipart/form-data`: a `manifest` part holding JSON, and one file part, named `agent` or `cli`, for each binary the manifest lists. The manifest holds the version to bring the Node to, the operating system and architecture the binaries were built for, and for each binary its SHA-256 and its size. The Agent refuses the call when the platform is not its Node's (`wrong_platform`), when a binary does not match its size or hash (`hash_mismatch`), when the parts and the manifest's list differ or a field is unknown (`malformed`), when it cannot stage a binary (`staging_failed`), and when it is already putting another version in place (`update_under_way`). A call repeated with the same version and binaries while they are still staged is answered `accepted` again.

The caller's credential travels in a header, not in the body, so the authentication record can settle its form, and how an Agent keeps accepting the form an earlier Hub presents, without touching this shape.

**A binary already at the version may be left out.** The manifest may omit the Agent or the CLI when the Hub holds it to be at the version already. The Agent then checks that its installed copy is at that version, and refuses the call with `not_at_version` when it is not, so a Hub with stale records learns it at once rather than through a bound. When neither binary differs from the version, the answer is `current` whether the manifest listed them or not.

**Every Agent process has an instance identity.** An Agent picks a random instance identity each time its process starts, and holds it until the process exits. It sends it with every report and every answer to the update call. A restart, whether the update's, a crash's, or a reinstall's, always gives a new instance identity, so no two processes share one.

**A step succeeds on a report from another instance.** The Hub records the instance that answered `accepted`. The step succeeds when, inside the step's bound, the Hub receives a report from an instance other than that one, naming both the Agent and the CLI at the Hub's version. When the answer said placing does not restart the Agent, because only the CLI was staged, a report from the same instance, received after the answer and naming both at the version, succeeds the step instead.

When the answer is `current`, the step succeeds at once, since the Agent has stated both versions in its answer and changed nothing.

A report that arrives after the bound, or from the instance that accepted the call when the Agent was to restart, is recorded as the Node's state like any other report and does not make the step succeed. A report naming another version, from any instance, does not either: an Agent that crashed before placing its binaries reports its old version under a new instance identity.

**The bound lives on the Hub.** Each of the first two steps of [ADR-0040](0040-the-hub-brings-every-agent-and-cli-to-its-version.md) has a bound: a duration in the Hub's settings, with a default, measured on the Hub's monotonic clock from the moment the Hub sends the step's first call. The bound covers the whole step: the call, the operation the Agent lets finish, placing and restarting, and the first report after. The Agent never learns the bound and never acts on it. When the bound passes without a succeeding report, the step has failed, and the Hub moves to the next step.

**The shape never changes.** The path, the manifest's fields, the part names, and the three answers are fixed from the first version that serves the call. No field is ever added to the request, so the Agent rejects any key it does not know. A reader of an answer ignores a field it does not know and takes any string as a refusal's reason, so an Agent may give a new reason code without changing the shape.

## Considered options

- **Answering after the restart.** The process that received the call does not survive it, so the answer would have to come from a process that never saw the request, over a connection held open across a restart.
- **The Hub polling health for the new version.** Health sits outside the credential check, so a health answer cannot show that the Agent accepts the Hub's credential, and a stale process could answer between placing and restarting.
- **Telling processes apart by a start time or a process ID.** A clock can step back, and a process ID is reused, so a report from the process before could pass for one from the process after.
- **Telling the Agent the bound.** The Agent could give up on its own, but the Hub moves to the next step on its own clock anyway, and two clocks deciding one step can disagree.
- **A JSON body with the binaries in base64.** Each binary grows by a third, and the whole body must be read before the manifest can be checked.
- **A manifest naming where the Agent fetches the binaries from the Hub.** The Agent would call the Hub inside the call, and the fetch path would be a second shape that never changes.
- **Requiring both binaries on every call.** Most updates change both, but a call to bring only the CLI back would carry the Agent's binary for nothing, and a Hub that already knows the Agent is at its version has no reason to send it.

## Consequences

- The Hub holds the instance identity of each step under way, and every report carries the identity of the instance that sent it.
- The Agent needs room to stage both binaries beside the installed ones while an update is under way.
- A Hub whose records say a binary is current, when it is not, is told so by `not_at_version` and can send the binary.
- A step's bound must outlast the longest operation an Agent lets finish, or step 2 stops that operation; the default is chosen with the Hub's steps.
- Where the Agent finds its installed CLI, and how it reads that CLI's version, is settled with the update call's implementation.
