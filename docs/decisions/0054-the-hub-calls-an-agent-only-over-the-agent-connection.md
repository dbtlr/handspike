---
type: adr
title: "ADR-0054 - The Hub calls an Agent only over the Agent connection"
description: "Every call the Hub makes to an Agent travels as a frame on the connection that Agent opened, after the Hub presents its credential there. The Agent downloads the binaries an update call names. An Agent at any version may connect to be updated. The Agent's listener serves only health, on the loopback address, and a Hub command hands its work to the serving Hub over a local socket."
status: accepted
created: 2026-12-14
modified: 2026-12-17
---

# ADR-0054 - The Hub calls an Agent only over the Agent connection

## Context

[ADR-0051](0051-the-agent-opens-an-encrypted-connection.md) and [ADR-0053](0053-an-operator-approves-an-agents-pairing-request.md) gave every paired Agent one encrypted connection to its Hub, which carried only a probe. The Hub's calls stayed where they were: the run call and the withdrawal ([ADR-0044](0044-the-hub-pushes-a-run-in-one-call-and-the-agent-logs-each-status.md)), the status call, the inventory refresh ([ADR-0049](0049-machine-inspection-and-node-inventory.md)) and the update call ([ADR-0041](0041-the-update-call-answers-at-once-and-a-step-succeeds-on-a-report-naming-its-attempt.md)) went to a listener on the Agent, over plain HTTP. So that work needed a protected network and an address at which the Hub could reach the Agent, and a Node approved without an address got none of it.

Four facts shape the move.

- Only the serving Hub holds the Agent connections. Three Hub commands, `node apply`, `node update` and `node inventory --refresh`, called the Agent from their own process.
- The update call carried the Agent's and the CLI's binaries in its body, up to 4 GiB each. A frame cannot carry that.
- A frame the size of a run is queued by the runtime when the peer reads slowly, and delivered later. A queue past the runtime's limit drops the frame instead. So a frame that was queued is not a frame that failed.
- No handspike version has shipped. The rules that fix a shape "from the first version that serves it" bind from the first shipped version, so the shapes below are the ones that become fixed.

## Decision

**Every call the Hub makes to an Agent travels over that Agent's connection.** The run call, the withdrawal, the status call, the inventory refresh and the update call are frames on the Agent connection. The Hub keeps no address for an Agent: `node approve` takes none and adoption records none. There is no second route. The Hub never calls an Agent's listener, and a call that cannot travel over the Agent connection is not made another way. SSH keeps what [ADR-0033](0033-the-hub-makes-a-machine-a-node-over-ssh.md) and [ADR-0045](0045-the-hubs-ssh-executor-runs-the-local-executor-on-the-far-machine.md) give it, such as adoption, inspection, and the reinstall step of [ADR-0040](0040-the-hub-brings-every-agent-and-cli-to-its-version.md). None of it carries a call to an Agent.

### Frames

Every frame is a text frame, and its first word names its kind.

| Frame | Sent by | Holds |
|---|---|---|
| `hello <party> <credential>` | The Hub, once, first | The Hub's program and version as the `Handspike-Version` header writes them, such as `hub/0.6.0`, and the Hub credential of this Node |
| `probe <id>` and `reply <id>` | The Hub, then the Agent | As ADR-0051 sets |
| `call <json>` | The Hub | A JSON object with `id`, a UUID the Hub picks, `name`, and `body` when the call has one |
| `answer <json>` | The Agent | A JSON object with the call's `id`, a `status` number, and `body` when the answer has one |

A receiver ignores a frame whose first word it does not know. The Agent accepts a frame of at most 4 MiB and 4 KiB, which holds the largest run call. The Hub accepts a frame of at most 64 KiB, which holds every answer.

**The Hub presents itself first.** The Hub's first frame on a connection is the `hello`. The Agent compares the hash of the credential with the hash it keeps, in constant time, as it checked the `Authorization` header of a call ([ADR-0053](0053-an-operator-approves-an-agents-pairing-request.md)). Until it has accepted a `hello`, the Agent answers nothing on that connection, a probe included. When the `hello` cannot be read, carries another credential, or comes a second time, the Agent closes the connection with code 1008 and the reason `unauthenticated`, and counts the attempt as failed for its reconnect delay. The Hub records that the Agent refused its credential. The credential in a `hello` is written nowhere, on either side.

**A connection is open for calls once the opening probe is answered.** The Hub sends the probe of the opening after the `hello`. An Agent connection is open for calls from the moment the Agent answers that probe until the connection closes. So the Ready state of ADR-0053 keeps its words and gains a meaning: an Agent that answered that probe accepted the Hub's credential.

A Hub that holds no Hub credential for a Node, the "to pair again" state of ADR-0053, sends nothing on that Node's connection but its checks. The connection stays open and is never open for calls.

**A call and its answer.** The Hub sends a call only on a connection that is open for calls, and only after it has checked again, at that moment, that it still accepts the Agent credential the connection was opened with, as ADR-0053 has it check before a probe. When it no longer accepts the credential, it closes the connection and the call never reached the Agent. So no call follows a revocation or a replacement onto the connection of the Agent that was paired before.

When the Hub is about to send a call and the Node's connection has its opening probe outstanding, the Hub waits for that probe, which ADR-0051 bounds at five seconds, before it decides.

The answer repeats the call's `id`, and its `status` is the number the call's own record gives its answers: the 200, 202, 409 and 503 of ADR-0044, and the 200, 202 and 422 of ADR-0041. The bodies keep the schemas those records set. Several calls can be outstanding on one connection. The Hub takes an answer only for a call it still waits for, on the connection it sent the call on, and ignores every other answer.

| Call `name` | Body | Answers | The Hub waits |
|---|---|---|---|
| `run` | The run push of ADR-0044, at most 4 MiB, with the sudo password of [ADR-0050](0050-authorize-sudo-for-one-apply-run.md) when the apply carries one | As ADR-0044 sets | 30 seconds |
| `withdraw` | The withdrawal of ADR-0044 | As ADR-0044 sets | 30 seconds |
| `status` | None | 200 with the Agent's status of ADR-0053 | 30 seconds |
| `inventory` | None | 200 with the `sequence` of the inventory the Agent published for this call, or 503 with `{"code":"inventory_unavailable"}` | 105 seconds |
| `update` | The manifest of ADR-0041 | As ADR-0041 sets | The rest of the step's bound |

The inventory answer is the one answer that changes: the listener answered 204 and named the sequence in a header, and a frame has no header.

The Agent answers a call it can identify and cannot serve:

- 400 with `{"code":"malformed"}` and a `detail` that names the field and no value, when the body does not fit the call's schema. The update call is the exception: ADR-0041 checks its manifest, and refuses one that does not fit with 422 and the reason `malformed`;
- 404 with `{"code":"not_found"}`, when it does not know the `name`;
- 426 with the body of ADR-0040, when the version check below refuses the call.

A `call` frame that holds no readable `id` gets no answer. The Agent serves one run call or withdrawal at a time, as ADR-0044 requires, and serves the other calls beside them.

**An Agent at any version may connect, and gets only the update call.** The Hub upgrades the connection of an Agent whose `Handspike-Version` header is well formed and names an Agent, whatever its version, and then checks its credential. The window of ADR-0040 still decides every other path the Agent uses, the report included, except the build download below. To an Agent whose connection names another version than the Hub's own, the Hub sends the `hello`, probes, and the update call, and nothing else. The Agent serves the update call from a Hub at any version, and every other call only when the `hello` names its own version, as ADR-0040 sets for the listener it replaces.

**The version a connection names is the Agent's version.** A Node whose Agent connection names another version than the Hub's own is not at the Hub's version, whatever its last report named. The Hub pushes it no run and starts the steps below. This is how the Hub learns the version of an Agent whose reports the window refuses.

The `hello`, the probe and its reply, the fields of a `call` and an `answer`, the update call's body and answers, and the build download below never change in shape from the first version that ships them. A Hub at any version uses them with an Agent at any version.

### What the Hub knows after it sends a call

- **The call never reached the Agent.** The Hub holds no connection open for calls for the Node, or the frame could not be sent. For a run, this is the refusal of ADR-0044: each operation is skipped, naming why, and the Node is behind.
- **The call got no answer.** The frame was sent, at once or into the runtime's queue, and no answer came before the Hub's wait ended or the connection closed. For a run, this is ADR-0044's unanswered push.

When a run call or a withdrawal gets no answer before its wait ends, the Hub closes the connection it sent it on. A frame still in the queue goes with the connection, and the Agent ignores every frame of a connection it has replaced. So a call the Hub gave up on never arrives after a call the Hub sent later.

The Hub withdraws an unanswered run on the Node's next connection that is open for calls, before any other run call, within the bound ADR-0044 sets and then whenever the Node next has such a connection.

The sudo password of a run call exists only in the frame and in each side's memory. A run that never reached the Agent, or was withdrawn, takes its authorization with it, and no later run inherits it (ADR-0050).

### The update call

**The update call names the binaries, and the Agent downloads them.** The call's body is the manifest of ADR-0041, unchanged: the attempt, the version, the target, and each binary's SHA-256 and size. It has no other part. The Agent checks the call in ADR-0041's order from the manifest on, with the version the `hello` named standing for the header's. It then downloads each binary it would stage from the Hub:

`GET /api/v1/builds/<target>/<program>`, where `<program>` is `agent` or `cli`.

The download goes over HTTPS to the Hub the anchor verifies, with the Agent's own credential and `Handspike-Version` header. The Hub serves this path to an Agent at any version. It answers 200 with the bytes of its own version's build for that target, and 404 with `{"code":"not_found"}` when it holds none. The Agent reads at most the size the manifest gave, writes the bytes to disk as they arrive, and checks the size and the hash. A listed binary the Agent would not stage is neither downloaded nor checked. A call answered `current` downloads nothing.

A download that fails, or ends short, refuses the call with the reason `download_failed`. That refusal does not fail the step: the Hub calls again within the step's bound, as it does after `update_under_way`.

The Agent answers `accepted`, `current` or `refused` once every binary it stages is checked, before it puts anything in place. The attempt identity, the update record, the three answers, the other refusal reasons, and the rule that a step succeeds on a report naming its attempt all stand as ADR-0041 sets them.

**The steps of ADR-0040 keep their order.**

- The Hub starts the steps for a Node that is not at its version when that Node's connection becomes open for calls, as well as on its schedule. The rule that holds a Node for an operator still holds it.
- Step 1 is **not reached** when the Hub could send the Agent no update call: the Node has no connection open for calls within 60 seconds of the step's start, or the Hub does not yet know the Node's build target. It is also not reached when its bound passes while the Node has no connection open for calls.
- Step 1 **fails** when the Agent refuses the call with a reason that ends the step, when the Agent closes the connection at the `hello`, which is how it refuses the Hub's credential, or when the bound passes while the Node's connection is open for calls.
- The Hub confirms that the Agent accepts its credential with a status call that answers 200 and names the Node and the Hub's version.
- Step 2, the reinstall over SSH, runs only for a Node the Hub holds an SSH route to. It keeps the listen address of the Agent's installed service when that is a loopback address. In place of any other, it installs the loopback address at the same port. A Node with no route is not reached by step 2.
- A Node neither step reached is offline, and the Hub tries again as above.
- A Node whose step 1 failed, and which step 2 had no route to, is held for an operator, as a Node both steps failed for is. The reason names step 1's failure, and that the Hub holds no SSH route to the machine.

**A Node to pair again is left out of the Hub's work,** as ADR-0053 leaves out a revoked Node. The Hub starts no step for it and pushes it no run, until it is paired again.

### The Agent's listener serves only health, on the loopback address

The Agent still listens, at `--listen`, by default `127.0.0.1:7421`. It refuses to start with a `--listen` that is not a loopback address. Adoption installs the Agent's service to listen on the loopback address, at the port the declaration names. The listener serves `GET /api/v1/health` and nothing else, for the Agent's service manager and for `service status`. Every other path under `/api/v1` answers 404, paired or not.

### The Agent reports once its connection is open for calls

When the Agent has answered the first probe after a `hello`, it makes a prompt report, without capturing ([ADR-0043](0043-the-agent-reports-its-state-shift-log-and-the-hub-answers-with-what-it-holds.md)). A retry that was waiting after a report got no answer is replaced by it. The Hub then holds what the Agent logged while it was away, and finishes the apply of a Node that is behind as it does after any report ([ADR-0031](0031-the-hub-plans-and-pushes-runs-of-operations.md)): it plans again from the state it now holds, and pushes what is still owed. The wait of ADR-0031 after a run's end does not hold an apply whose push never reached the Agent since that end, so a change made while a Node was away is applied when it returns. The connection itself starts no run, and changes no capture schedule.

### A Hub command hands its work to the serving Hub

The serving Hub listens on a Unix socket in a folder named `serve` beside its database. The folder is owned by the Hub's account with mode 0700, so whoever can use the socket can already open the database. The socket speaks HTTP, with no credential. A command names its own version, and the serving Hub answers 426 to another one, so a command from a newer binary says to restart the Hub's service.

| Command | What the serving Hub does |
|---|---|
| `node apply <node>` | The plan and the apply of [ADR-0046](0046-a-cli-request-acts-on-its-own-node-and-apply-pushes-the-plan-it-showed.md) for the named Node, through the handlers that serve the CLI's requests, without the grant check. The plan, its digest, the push and the sudo rules are the ones a CLI on that Node would get. |
| `node update <node>` | The steps of ADR-0040 for that Node, as an operator's ask. It answers when they end. |
| `node inventory <node> --refresh` | The inventory call. It answers when the Agent has. |

The serving Hub plans from its own Fleet configuration, so `node apply` takes no `--fleet`. A sudo password crosses the socket in the body of what the command sends, and stays in memory.

When no Hub is serving, each of these commands fails, and says to start `handspike-hub serve`. A command that only reads or writes the database, such as `node list`, `node plan`, `node approve` and `node inventory` without `--refresh`, works as before.

One Hub serves a database. `serve` takes a lock in the `serve` folder before it listens, and a second `serve` on the same database fails, naming the lock.

### What this record replaces in earlier records

The accepted records keep their text. Each names this record in its changelog, and these statements of theirs no longer hold:

- **ADR-0041.**
  - The update call is no longer `POST /api/v1/update` with a `multipart/form-data` body, and no longer carries a binary. The parts of its body, their limits, and the refusals that name a part no longer arise.
  - Its checks of the header and the credential happen at the `hello`.
  - A listed binary whose program is already at the version is no longer checked: the Agent downloads and checks only what it stages.
  - The shape that never changes is the one this record sets. No version shipped the earlier one.
  - The option it rejected, a manifest that names where the Agent fetches the binaries, is the one taken here. The two costs it named are accepted: the Agent calls the Hub inside the call, and the download path is a second shape that never changes.
  - Of its changelog: the Hub no longer streams the call's body, `node update` no longer runs the steps in its own process, and a step 1 with no known target is not reached, where it failed at once.
- **ADR-0051.** The Agent connection carries the Hub's calls, not only the probe. The Hub no longer applies the version window to the connection.
- **ADR-0053.**
  - `node approve` takes no `--agent-url`.
  - The Agent serves no status call at `GET /api/v1/status`; the Hub's own stays.
  - The Hub presents its credential in the `hello`, not in an `Authorization` header. The credential's form, and the rule that forms only add, stand, and apply to the `hello`.
  - An Agent refuses the Hub's credential by closing the connection, not with the 401 answer, which the Hub's own paths keep.
  - No path of the Agent's listener sits behind the version check or the credential check: health never did, and the rest answer 404.
  - A Node to pair again is left out of the Hub's work, as a revoked Node is.

The proposed records this one touches, ADR-0001, 0010, 0033, 0040, 0044, 0049 and 0050, are edited where they stand.

The existing inventory call also requests fresh package evidence on supporting Agents. That evidence reaches the Hub through the report. The call keeps its existing body, answer and timeout. Delegated package upgrades use no new call. Policy delivery uses the ordinary run call, and disconnected activity reaches the Hub by report.

## Considered options

- **Falling back to the listener when no connection is open.** It keeps plain HTTP and a second route to every Agent, and every delivery rule would need a case for each route.
- **Binaries as frames on the connection.** Hundreds of megabytes would share one queue with runs and probes, and would need flow control of their own.
- **An operator credential for Hub commands, over the Hub's HTTPS API.** It adds a kind of credential, its grants, and a way to issue it, for a caller that already has the database.
- **A table the serving Hub polls for commands.** A sudo password would rest in the database.
- **Retiring the Hub credential.** A serving certificate's key would then be enough to command every Node.
- **Refusing a connection from an Agent outside the window.** A Node away for three minor versions, with no SSH route, could then be recovered only by hand.
- **Pushing when a connection becomes open for calls, without a report.** The Hub would plan from state older than the Node's time away.
- **Trying again without end when step 1 fails and no SSH route exists.** A refusal that does not pass, such as a build for the wrong platform, would be downloaded and refused every ten minutes.

## Consequences

- A Node needs one thing from its network: a route out to the Hub.
- The Hub cannot call an Agent whose connection is not open for calls. Its work for that Node waits, with the Node behind, until the report that follows the next connection.
- A Hub command that changes a Node needs the Hub to be serving.
- Every paired Agent can download the Hub's builds. They hold no secret.
- A run call of several megabytes can sit in the runtime's queue behind a slow link, and counts as sent. The Hub's wait, and the withdrawal after it, settle it.
- A Node that goes offline while step 1 is under way is offline, not held, and is brought to the Hub's version when it returns.
- An Agent built before this record has no call the Hub can reach it with. It is installed again.

## Changelog

- 2026-12-14: The code landed with this record, so it is accepted. The frames are in `packages/api/src/connection.ts` and the two ends of the Agent connection in `packages/service/src/hub-connections.ts` and `agent-connection.ts`. The Hub's calls are in `apps/hub/src/runs/agent-client.ts` and `apps/hub/src/update/client.ts`, its build download in `apps/hub/src/http/app.ts`, and its local socket in `apps/hub/src/local/`. The Agent serves the calls in `apps/agent/src/connection/calls.ts`, and downloads an update's binaries in `apps/agent/src/update/download.ts`.
- 2026-12-15: Use the existing calls for package evidence and policy delivery.
- 2026-12-17: Add the network call and the local node verify-network command. Network holds limit version repair to an operator-requested update call. See [ADR-0056](0056-network-recovery.md).
