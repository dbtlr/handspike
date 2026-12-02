---
type: adr
title: "ADR-0044 - The Hub pushes a run in one call, and the Agent logs each status in its state-shift log"
description: "The Hub pushes a run to the Agent's run call, and the Agent accepts it by logging it before it answers, naming where the acceptance sits in its log. The Agent works its runs one at a time, logs each change of an operation's status as an entry, reports it at once, and captures its Node when a run ends. At every start it ends the runs it held. The Hub folds the entries into its record of each run, and fails a run whose acceptance a Node's log lost."
status: proposed
created: 2026-12-02
modified: 2026-12-02
---

# ADR-0044 - The Hub pushes a run in one call, and the Agent logs each status in its state-shift log

## Context

[ADR-0031](0031-the-hub-plans-and-pushes-runs-of-operations.md) has the Hub push each run to the Node's Agent, the Agent work its runs as a queue, and every change of an operation's status reach the Hub, which records it. It leaves the call, how the statuses travel, and how a completed operation reaches the Node's state to be settled where runs are built. [ADR-0040](0040-the-hub-brings-every-agent-and-cli-to-its-version.md) has an Agent that starts at a new version end the runs it held and keep the statuses the Hub has not received in a form every version reads. [ADR-0043](0043-the-agent-reports-its-state-shift-log-and-the-hub-answers-with-what-it-holds.md) already delivers the Agent's state-shift log to the Hub in order, survives a lost connection and a restart, and turns a restored or lost log into a gap.

A status has to outlive the Agent process that wrote it, reach the Hub in order, and survive the Agent's state being restored from a snapshot. So does the fact that the Agent accepted a run at all.

## Decision

**A run is pushed in one call.** The Hub pushes a run with `POST /api/v1/runs` on the Agent, behind the version check and the Hub's credential ([ADR-0040](0040-the-hub-brings-every-agent-and-cli-to-its-version.md), [ADR-0042](0042-bearer-credentials-and-the-hub-pairs-and-revokes-a-node.md)). The request names:

- `run`: the run's identity, a random UUID the Hub picks;
- `operations`: each operation of [ADR-0032](0032-operations-are-carried-out-by-formulas.md), with its identity, unique in the run, its formula and the formula's version, its inputs, the identities of the operations it requires, and whether it is `attended` ([ADR-0004](0004-operations-are-routine-unless-marked-attended.md)) or a `barrier` ([ADR-0031](0031-the-hub-plans-and-pushes-runs-of-operations.md)).

The request refuses a field it does not know, at every level, as every request does ([ADR-0040](0040-the-hub-brings-every-agent-and-cli-to-its-version.md)). A run holds at least one operation and at most 512, and its body at most 4 MiB. A required identity the run does not hold, and a cycle of requirements, are not refused: the operations they reach fail, naming the cause, as a formula's unknown shape does ([ADR-0032](0032-operations-are-carried-out-by-formulas.md)).

The Agent accepts a run only from a Hub at its own version, since a run is planned against the formulas of that version; a Hub at another version is answered 409 with `{"code":"other_version"}`. It holds at most eight runs, counting the one it works, and answers 503 with `{"code":"too_many_runs"}` when it holds eight. A refused run is not held, and none of it is carried out.

**The Agent accepts a run by logging it.** Before it answers, the Agent appends a `run` entry to its state-shift log with the event `accepted`, the run's identity, and the identities of its operations, in the request's order. It answers 202 with the run's identity and the log identity, sequence, and digest of that entry. A run the current log already holds as accepted is answered 202 with the same entry, and is not carried out a second time, so the Hub can push again when a push got no answer. The entry does not carry the operations' inputs, which can be large and can carry secret values: the Agent keeps them in memory while it holds the run. While a report is on its way to the Hub, the Agent waits for it to end before it appends an acceptance, so every report it sends after answering a push names the acceptance.

**A push that got no answer is withdrawn.** The Hub settles a push that got no answer with `POST /api/v1/runs/withdraw`, behind the same checks, naming the run. When the current log holds the run as accepted, the Agent answers 200 with `accepted` and the same entry as the push would have. Otherwise it appends a `run` entry with the event `withdrawn` and answers 200 with `withdrawn`; from then on a push of that run is refused with 409 and `{"code":"withdrawn"}`, so a push that reaches the Agent late is never carried out. The Agent serves one push or withdrawal at a time, so the two answers never disagree.

**The Agent works one run at a time.** It works its runs in the order it accepted them; a run accepted while another is working waits. Within a run it starts an operation once every operation it requires has completed, as [ADR-0031](0031-the-hub-plans-and-pushes-runs-of-operations.md) sets out. An attended or barrier operation is carried out alone, never in one program call with others ([ADR-0032](0032-operations-are-carried-out-by-formulas.md)), so its failure is its own.

**Each change of status is an entry.** When an operation starts, the Agent appends an `operation` entry naming the run, the operation, and the status `working`. When it ends, it appends one naming `completed`, `failed`, or `skipped`, with the detail: the redacted output and findings of a completed or failed operation, and, for a skipped one, the operation whose failure or whose stopping of the run caused it. `pending` is never logged: every operation of an accepted run is pending until an entry says otherwise. Detail longer than 256 KiB as UTF-8 is cut to that, ending with a note of how much was cut, so an entry stays under the bound on one entry ([ADR-0043](0043-the-agent-reports-its-state-shift-log-and-the-hub-answers-with-what-it-holds.md)). After it appends an entry, the Agent reports promptly, without capturing.

**A failure skips what depends on it, and some failures stop the run.** When an operation fails, every operation that requires it, directly or through others, is skipped and names it. When an attended or a barrier operation fails, every operation that has not started is skipped and names it, and the operations that are working finish.

**A run ends with an entry, and then the Agent captures.** When every operation of a run has completed, failed, or been skipped, the Agent appends a `run` entry with the event `ended`, then checks in: it captures its Node and logs what changed, as on its schedule ([ADR-0043](0043-the-agent-reports-its-state-shift-log-and-the-hub-answers-with-what-it-holds.md)), and reports. That is how a completed operation reaches the Node's state on the Hub: Node state stays what capture found, and the `operation` entries show each step as it happened.

**At every start, the Agent ends the runs it held.** It reads its log for runs accepted and not ended. In each, an operation whose last entry is `working` is failed, its detail saying the Agent stopped while it worked; an operation with no entry is skipped, because the run stopped; then the run's `ended` entry is appended. These are [ADR-0040](0040-the-hub-brings-every-agent-and-cli-to-its-version.md)'s rules for a start at a new version, applied at every start, since the operations' inputs did not outlive the process that held them. The entries reach the Hub with the Agent's first report that carries entries, before the Hub plans for the Node again.

**When the Agent moves its log aside, it lets go of its runs.** On a conflict, or any other move of its log aside ([ADR-0043](0043-the-agent-reports-its-state-shift-log-and-the-hub-answers-with-what-it-holds.md)), the Agent lets the operations that are working finish, starts nothing more, and drops every run it holds, writing nothing about them into the new log. The Hub then finds them lost, as below.

**The report names the end of the Agent's log.** Every report names `end`: the sequence and digest of the last entry in the Agent's log when it built the report, or none for an empty log. A report grows by adding this field, as [ADR-0043](0043-the-agent-reports-its-state-shift-log-and-the-hub-answers-with-what-it-holds.md) allows.

**Entry kinds are a change to the log's schema.** The log refuses an entry of a kind its version does not know, so a version that adds a kind adds a migration of the log. An Agent brought back to an earlier version then finds a log migrated past what it reads and moves it aside, as for any later log ([ADR-0040](0040-the-hub-brings-every-agent-and-cli-to-its-version.md)), and the Hub records a gap. The statuses in such a log are those of runs an earlier Hub could not read; the Hub finds those runs lost.

**The Hub pushes only where a run can be carried out.** It pushes a run to a Node only while the Node is paired ([ADR-0042](0042-bearer-credentials-and-the-hub-pairs-and-revokes-a-node.md)) and its last report names the Hub's version ([ADR-0040](0040-the-hub-brings-every-agent-and-cli-to-its-version.md)), at the Agent's address the Hub records for the Node. An operator gives that address when pairing the Node, and making a machine a Node ([ADR-0033](0033-the-hub-makes-a-machine-a-node-over-ssh.md)) will give it in the same place.

**The Hub keeps a record of each run.** Before it pushes a run, the Hub records it with every operation pending. It then records the call's outcome:

- **accepted**, with the log identity, sequence, and digest the answer named;
- **refused**, with the answer, when the Agent answered with a refusal; each operation is then skipped, naming the refusal;
- **unanswered**, when neither the push, tried again for a bound the Hub sets, nor a withdrawal got an answer. The Hub withdraws the run when it next reaches the Agent, before it pushes anything else, and records the withdrawal's answer: accepted at the entry it names, or **withdrawn**, with each operation skipped, naming the withdrawal.

When the Hub records a report's entries, it folds each `run` and `operation` entry into its record of the run it names, in the same transaction as the Node's state ([ADR-0043](0043-the-agent-reports-its-state-shift-log-and-the-hub-answers-with-what-it-holds.md)): an operation takes the status and detail of its latest entry, and a run's `ended` entry ends its record. An entry for a run the Hub never pushed is recorded in the Node's history, and changes no run. The Hub keeps its own time for each status, and the Agent's beside it, as for every entry.

**An accepted run lives in the log the Agent named.** The Hub knows the acceptance entry by its answer, before it holds that entry. It treats any other content in that place as a fork of the log ([ADR-0043](0043-the-agent-reports-its-state-shift-log-and-the-hub-answers-with-what-it-holds.md)), and answers the report 409 with `{"code":"log_conflict"}`:

- an entry of that log at the acceptance's sequence with another digest;
- a report under that log whose `end` is before the acceptance's sequence, or at it with another digest.

So a log that lost a run's acceptance, as after a restore from a snapshot, is moved aside like any forked log, and the Hub records a gap.

**A run whose log the Node left is lost.** When the Node's current log changes, every run accepted under an earlier log that the Hub does not hold as ended is lost: each of its operations not yet completed, failed, or skipped is failed, its detail saying the run was lost, and its record ends. A declared action in a lost run has its outcome recorded as unknown, and is not planned again until someone asks ([ADR-0031](0031-the-hub-plans-and-pushes-runs-of-operations.md)). A `run` entry with the event `accepted` for a run the Hub holds as unanswered makes it accepted at that entry; for a run the Hub holds as withdrawn or refused, it is recorded in the Node's history and changes no run.

## Considered options

- **Statuses as a field of every report.** Every report would carry each held run's statuses and detail again until the Hub held them, and the Agent would need its own record of what the Hub holds, which [ADR-0043](0043-the-agent-reports-its-state-shift-log-and-the-hub-answers-with-what-it-holds.md) rejected for entries.
- **A separate call for statuses.** A second delivery path beside the report, with its own store for what the Hub has not received and its own retry.
- **A separate store of the runs the Agent holds.** Its state would have to agree with the log through crashes and restores; the log already holds every acceptance and every status in order.
- **Settling a push that got no answer from the end of the Agent's log.** A report the Agent built before the push but the Hub read after it would show a log without the acceptance, and the Hub would skip operations the Agent was carrying out. A withdrawal is answered by the Agent in its own order of pushes, so its answer is final.
- **A list of the runs the Agent holds in every report.** The Hub can read the same from the `run` entries, and a list taken from a restored Agent would agree with the restored log, so a lost run would not show.
- **Capturing after each operation.** Fresher state at every step, at the cost of one capture per operation, and capture can take minutes. A formula's name does not name the capture provider it changes.
- **Folding an operation's desired state into the Node's state.** A second form of Node state beside what capture found, which would have to match capture exactly.
- **Logging `pending` for every operation at acceptance.** One entry per operation of every run, saying what the acceptance already says.
- **Resuming a run after a restart.** The Agent would have to keep each operation's inputs, which can carry secret values, on disk.

## Consequences

- The run call, its answers, the `run` and `operation` entry kinds, and the report's `end` are part of the API between the Hub and the Agent, and grow only by adding.
- A restart, for any reason, ends every run the Agent held, and the Hub plans their unfinished operations again. A completed operation keeps its status.
- An Agent's log holds a few entries for each operation it carries out, and grows with them.
- A Node's state reflects a run only once the capture after it is reported, so a run that ends a moment before the Node goes offline leaves its statuses on the Hub and its effect on the Node's state for the next report.
- The Hub notices that a Node's log lost an acceptance only when the Node reports again under that log, and then through the same conflict and gap as any restored log.
