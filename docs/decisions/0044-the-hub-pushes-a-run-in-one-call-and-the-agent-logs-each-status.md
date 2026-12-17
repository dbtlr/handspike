---
type: adr
title: "ADR-0044 - The Hub pushes a run in one call, and the Agent logs each status in its state-shift log"
description: "The Hub pushes a run once, naming the log it holds as the Node's current one, and the Agent accepts it by logging it before it answers. The Agent works its runs one at a time and logs each change of an operation's status as an entry, and it starts an operation only once the Hub holds the entry that says so. It captures its Node when a run ends, and at every start it ends the runs it held. A push that got no answer is withdrawn. The Hub folds the entries into its record of each run, and records a run whose log the Node left as lost. A run the Hub carries out itself over SSH, such as adoption, is recorded apart, with each operation recorded as working before it starts."
status: proposed
created: 2026-12-02
modified: 2026-12-17
---

# ADR-0044 - The Hub pushes a run in one call, and the Agent logs each status in its state-shift log

## Context

[ADR-0031](0031-the-hub-plans-and-pushes-runs-of-operations.md) has the Hub push each run to the Node's Agent. The Agent works its runs as a queue, and every change of an operation's status reaches the Hub, which records it. ADR-0031 leaves three things to be settled where runs are built: the call, how the statuses travel, and how a completed operation reaches the Node's state. [ADR-0040](0040-the-hub-brings-every-agent-and-cli-to-its-version.md) has an Agent that starts at a new version end the runs it held, and keep the statuses the Hub has not received. [ADR-0043](0043-the-agent-reports-its-state-shift-log-and-the-hub-answers-with-what-it-holds.md) already delivers the Agent's state-shift log to the Hub in order. It survives a lost connection and a restart, and it turns a restored or lost log into a gap.

A status has to outlive the Agent process that wrote it, and reach the Hub in order. The Agent's state can be restored from a snapshot or moved aside, which loses what the Hub had not yet received. So the Hub has to know an operation may have run before it runs. Otherwise a restore could hide that it ran, and a declared action ([ADR-0047](0047-the-core-owns-primitives-lanes-and-composition-never-policy.md)) could be planned again after it took effect.

## Decision

**A run is pushed once.** The Hub pushes a run with the run call, a `run` call on the Node's Agent connection, which the Agent serves only from a Hub at its own version that presented the Hub's credential ([ADR-0054](0054-the-hub-calls-an-agent-only-over-the-agent-connection.md)). The call names:

- `run`: the run's identity, a random UUID the Hub picks;
- `log`: the log identity the Hub holds as the Node's current log ([ADR-0043](0043-the-agent-reports-its-state-shift-log-and-the-hub-answers-with-what-it-holds.md));
- `operations`: each operation of [ADR-0032](0032-operations-are-carried-out-by-formulas.md), with:
  - its identity, unique in the run, and at most 1 KiB as a JSON string;
  - its formula and the formula's version;
  - its inputs;
  - the identities of the operations it requires;
  - whether it is `attended` ([ADR-0004](0004-operations-are-routine-unless-marked-attended.md)) or a `barrier` ([ADR-0031](0031-the-hub-plans-and-pushes-runs-of-operations.md)).

An operator-authorized apply can also carry the sudo password for that run ([ADR-0050](0050-authorize-sudo-for-one-apply-run.md)). It stays in memory apart from the operations, outside every log entry. A duplicate push supplies no new authorization.

The request refuses a field it does not know, at every level, as every request does ([ADR-0040](0040-the-hub-brings-every-agent-and-cli-to-its-version.md)). A run holds at least one operation and at most 512, and its body at most 4 MiB.

The Hub never sends the same push twice. A push that might have reached the Agent and got no answer is withdrawn, as below.

**The Agent answers a push in a fixed order:**

1. **The current log is not the one the push names.** The Agent answers 409 with `{"code":"log_changed"}`.
2. **The current log holds the run as accepted.** The Agent answers 202 with the entry of its acceptance, and carries out nothing more of it.
3. **The current log holds the run as withdrawn.** The Agent answers 409 with `{"code":"withdrawn"}`.
4. **The Agent holds eight runs, counting the one it works.** It answers 503 with `{"code":"too_many_runs"}`.
5. **Otherwise, it accepts the run.**

A run refused in any of these ways is not held, and none of it is carried out.

**An answer the Agent cannot log ends the Agent.** When the Agent cannot append the `accepted` entry of a push, or the `withdrawn` entry of a withdrawal, it answers 503 with `{"code":"agent_ending"}` and ends, so that its next start recovers from its log. From then on it answers every push and withdrawal the same way and logs nothing. The Hub reads that answer as no answer: it withdraws the run, and the withdrawal settles once the Agent has started again.

**The Agent accepts a run by logging it.** Before it answers, the Agent appends a `run` entry to its state-shift log. The entry carries the event `accepted`, the run's identity, and the identities of its operations, in the request's order. The Agent answers 202 with the run's identity, and the log identity, sequence, and digest of that entry. The entry does not carry the operations' inputs, which can be large and can carry secret values. The Agent keeps them in memory while it holds the run.

**A push that got no answer is withdrawn.** The Hub settles such a push with the withdrawal, a `withdraw` call on the Agent connection, behind the same checks. The call names the run and the log the Hub holds as current. The Agent serves one push or withdrawal at a time, so the two never disagree. It answers:

- 409 with `log_changed`, as for a push, when the current log is not the one named;
- 200 with `accepted`, naming the entry of the acceptance, when the current log holds the run as accepted;
- otherwise, 200 with `withdrawn`. The Agent first appends a `run` entry with the event `withdrawn`, and the answer names that entry. From then on, a push of that run is refused.

**The Agent works one thing at a time.** It works its runs in the order it accepted them, and a run accepted while another is working waits. Within a run, it starts an operation once every operation it requires has completed, as [ADR-0031](0031-the-hub-plans-and-pushes-runs-of-operations.md) sets out. It works one operation at a time, or one program call that applies several operations of one formula ([ADR-0032](0032-operations-are-carried-out-by-formulas.md)). An attended or barrier operation is never in such a call with others. So when it fails, nothing else is working.

**A run carrying sudo authorization checks it once before the first operation.** A refusal skips every operation and ends the run with a distinct reason. A need for sudo discovered in a run without authorization is a distinct reason for an operation to fail. Both outcomes reach the Hub through the ordinary status and run records ([ADR-0050](0050-authorize-sudo-for-one-apply-run.md)).

**An operation starts only once the Hub holds its `working` entry.** Before the Agent carries out an operation, it appends an `operation` entry naming the run, the operation, and the status `working`. It then reports promptly, and waits until a report's answer shows that the Hub holds that entry. Only then does it start the operation. While the Hub cannot be reached, the run waits, and the Node is behind. So every operation that may have run is one whose `working` entry the Hub holds.

**Each later change of status is an entry too.** When an operation ends, the Agent appends an `operation` entry naming `completed`, `failed`, or `skipped`, with the detail:

- for a completed or failed operation, the redacted output and findings;
- for a skipped one, why it was not tried: the operation that failed or stopped the run, the Agent's start, or the run being withdrawn or lost.

`pending` is never logged: every operation of an accepted run is pending until an entry says otherwise. The detail is cut so that the entry's payload, as canonical JSON, stays within 256 KiB, ending with a note of how much was cut. This keeps an entry under the bound on one entry ([ADR-0043](0043-the-agent-reports-its-state-shift-log-and-the-hub-answers-with-what-it-holds.md)). After it appends an entry, the Agent reports promptly, without capturing.

**A failure skips what depends on it, and some failures stop the run.**

- An operation whose requirements form a cycle, or name an operation the run does not hold, fails, naming the cause. These failures are decided before any operation of the run starts, and are never also skips.
- When an operation fails, every operation not yet decided that requires it, directly or through others, is skipped and names it.
- When an attended operation or a barrier fails, every operation not yet started and not yet decided is skipped and names it.

**A run ends after the Agent captures.** When every operation of a run has completed, failed, or been skipped, the Agent captures its Node and logs what changed, as on its schedule ([ADR-0043](0043-the-agent-reports-its-state-shift-log-and-the-hub-answers-with-what-it-holds.md)). Then it appends a `run` entry with the event `ended`, and reports. That is how a completed operation reaches the Node's state on the Hub. Node state stays what capture found, the `operation` entries show each step as it happened, and by the time the Hub holds the `ended` entry, it holds what that capture logged. A capture that is abandoned or fails for a provider logs what ADR-0043 sets for it, and the run still ends.

**At every start, the Agent ends the runs it held.** It reads its log for runs accepted and not ended, and ends each one:

- An operation whose last entry is `working` is failed. Its entry is marked `interrupted`, and its detail says the Agent stopped while the operation was working or waiting for the Hub to hold its `working` entry.
- An operation with no entry is skipped, because the run stopped.
- The run's `ended` entry is appended once the capture at the start has logged what it found.

These are [ADR-0040](0040-the-hub-brings-every-agent-and-cli-to-its-version.md)'s rules for a start at a new version, applied at every start, because the operations' inputs did not outlive the process that held them. The entries reach the Hub in the reports after the start, ahead of anything the Agent logs later. The Agent appends each run's `ended` entry after the capture of the check-in it makes at its start, so the entry follows what that capture logged.

**When the Agent stops on purpose, it leaves its runs to its next start.** When it stops for the update call ([ADR-0040](0040-the-hub-brings-every-agent-and-cli-to-its-version.md)), or because its service manager stops it, it lets the operation or program call that is working finish and starts nothing more. Its next start ends the runs it held, as above.

**When the Agent moves its log aside, it lets go of its runs.** This happens on a conflict, or on any other move of its log aside ([ADR-0043](0043-the-agent-reports-its-state-shift-log-and-the-hub-answers-with-what-it-holds.md)). The Agent lets the operation or program call that is working finish, and starts nothing more. It drops every run it holds and writes nothing about them into the new log. The statuses in the old log that the Hub had not received go with it.

**Entry kinds are a change to the log's schema.** The log refuses an entry of a kind its version does not know, so a version that adds a kind adds a migration of the log. An Agent brought back to an earlier version then finds a log migrated past what it reads. It moves that log aside, as it does any later log ([ADR-0040](0040-the-hub-brings-every-agent-and-cli-to-its-version.md)), and the Hub records a gap.

**The Hub pushes only where a run can be carried out.** It pushes a run to a Node only when three things hold:

- the Node is paired ([ADR-0053](0053-an-operator-approves-an-agents-pairing-request.md));
- its last report and its Agent connection both name the Hub's version ([ADR-0040](0040-the-hub-brings-every-agent-and-cli-to-its-version.md));
- the Hub holds no run for it as unanswered.

The Hub pushes over the Node's Agent connection, and only while that connection is open for calls ([ADR-0054](0054-the-hub-calls-an-agent-only-over-the-agent-connection.md)). It keeps no address for an Agent.

**The Hub keeps a record of each run.** Before it pushes a run, the Hub records it with every operation pending. It then records the call's outcome, for a run that still has none; an acceptance the Hub learned from a report first stands:

- **accepted**, at the entry the answer named;
- **refused**, when the Agent answered with a refusal, or the push never reached it because the Hub held no Agent connection open for calls for the Node, or the frame could not be sent. Each operation is then skipped, naming why.
- **unanswered**, when the push may have reached the Agent and got no answer. A run the Hub recorded and holds no outcome for, such as after the Hub restarted mid-push, is unanswered too.

The Hub withdraws an unanswered run. It tries again within a bound it sets, and then whenever it next reaches the Agent, before it pushes anything else, until the run is no longer unanswered. For a run it still holds as unanswered, it records the answer: accepted at the entry named, or **withdrawn**, with each operation skipped, naming the withdrawal. An answer of `log_changed` also makes the run withdrawn. A withdrawn run never ran: no operation starts until the Hub holds its `working` entry, which follows the run's acceptance in the same log, and a Hub that holds an acceptance holds the run as accepted, not unanswered. An answer for a run the Hub no longer holds as unanswered changes no run; the Hub keeps only the place it names, for the check below.

**The Hub folds the entries into its records.** When it records a report's entries, the Hub folds each `run` and `operation` entry into its record of the run it names. It does this in the same transaction as the Node's state ([ADR-0043](0043-the-agent-reports-its-state-shift-log-and-the-hub-answers-with-what-it-holds.md)).

- An operation takes the status and detail of its latest entry.
- A run's `ended` entry ends its record.
- A `run` entry with the event `accepted`, for a run the Hub holds as pending or unanswered, makes it accepted at that entry.
- A `run` entry with the event `withdrawn`, for a run the Hub holds as unanswered, makes it withdrawn, as the withdrawal's answer would.
- A `run` entry with the event `accepted` for a run the Hub never pushed, holds as refused or withdrawn, or holds as accepted at another place, is a fork: no honest log holds one, since the Hub pushes each run once. The Hub answers the report 409 with `{"code":"log_conflict"}` and records nothing from that entry on, so no `working` entry after it is ever held and none of the run is carried out.
- Any other entry for a run the Hub never pushed, or holds as refused or withdrawn, is recorded in the Node's history and changes no run.
- A declared action failed as `interrupted` has its outcome recorded as unknown, and is not planned again until someone asks ([ADR-0031](0031-the-hub-plans-and-pushes-runs-of-operations.md)). When the Hub first holds the operation's `working` entry in the same report as that failure, the Agent never had leave to start it, and the Hub records that it never ran.

The Hub keeps its own time for each status, and the Agent's beside it, as for every entry.

**The entries the Hub learned by answer are part of the log.** The Hub learns an acceptance or a withdrawal from its answer, before it holds the entry. It treats any other content in that place of that log as a fork ([ADR-0043](0043-the-agent-reports-its-state-shift-log-and-the-hub-answers-with-what-it-holds.md)), and answers the report that carries it 409 with `{"code":"log_conflict"}`. So a log that lost an acceptance or a withdrawal, as after a restore from a snapshot, is moved aside like any forked log, once it logs anything in that place, and the Hub records a gap.

**A run whose acceptance left the Node's log is lost.** A run is lost when the Hub holds it as accepted, does not hold it as ended, and the place of its acceptance is no longer in the Node's log. That is so when the Node's current log changes and the run was accepted under another, when the Hub records an acceptance under a log the Node already left, and when the Hub records an answer to a push or a withdrawal that names an acceptance at a place it already holds with other content. The Hub then ends the run's record:

- An operation whose `working` entry the Hub holds, and that has no later status, is failed, its detail saying the run was lost. A declared action in that state has its outcome recorded as unknown.
- Every other operation not yet decided is skipped, naming the lost run. Its `working` entry was never held, so it never started.

**Delegated package upgrades share the run queue.** The policy replacement is a pushed operation. Its `working` entry must reach the Hub before the Agent changes the kept policy. A scheduled pass waits for held runs and uses the policy then in force. Runs accepted during the pass wait for it to end. An independent upgrade starts and finishes in the same local log under the rules below. It has no run identity and can finish without a connection.

## Activity and independent attempts

The Hub records each pushed operation in the [activity audit log](../activity.md) as it folds the statuses of a run it accepted for that Node. The source is `operator` for an apply and its later continuation. The audit records no individual operator identity. A `working` status still precedes the gate. An interruption records when the Hub knows the Agent never had leave to start. The Hub also records the operations it skips on refusal, withdrawal or loss, and the ones a lost run interrupts. The run and subject identify the attempt. The optional `from` and `candidate` fields of a working package status give the last observation available when the run began. The optional `to` of a completed one gives versions verified and kept. These fields carry no declaration.

A change the Agent attempts independently has no Hub run or pushed operation. The Agent appends a `started` activity entry before acting. It appends `completed` after verification and keeping the result, or `failed` on failure. Each outcome names the sequence of its start in this log. At startup the Agent appends `interrupted` for each start without an outcome, once. When the Hub learns the Node left that log, it marks any such start it still holds open as interrupted with unknown outcome.

The Agent records a hold as `held`, a changed hold as `hold-changed`, and a confirmed clearance as `cleared`. It compares each observation with the last transition for that subject in the same log. Repeated or quiet checks append nothing. It can record these entries and attempts while disconnected.

Recording is separate from authorizing or scheduling work. No activity entry can start an operation, grant independent work, settle a pushed run, or carry a sudo password or its authorization. The gate for a pushed operation applies even if the Agent has logged independent activity for that subject.

## A run the Hub carries out itself

Some runs have no Agent to carry them out. Adoption, which makes a machine a Node ([ADR-0033](0033-the-hub-makes-a-machine-a-node-over-ssh.md)), runs before the machine has one. The Hub carries out such a run itself, through its SSH executor ([ADR-0045](0045-the-hubs-ssh-executor-runs-the-local-executor-on-the-far-machine.md)). Until a run can mix the two, as the last part of this record leaves to later records, a run is carried out wholly by the Hub or wholly by an Agent.

**The Hub records such a run apart from the runs it pushes.** A pushed run's record describes the push and the Agent's log: the log the push named, the outcome of the call, and the place of the acceptance. A run the Hub carries out itself has no call, no log, and no acceptance, and its machine need not be a paired Node yet. Its record names the machine's Node identity, paired or not, and holds:

- the run's identity, a random UUID the Hub picks;
- each operation as a pushed run's record holds it, without its inputs: its identity, its formula and the formula's version, the operations it requires, and whether it is attended or a barrier;
- for each operation, the login its executor goes through, the bootstrap credential or the Hub's own key, and the account the executor acts as;
- each operation's status, one of the same five, with its detail and the Hub's time of it;
- when the Hub recorded the run, and when the run ended.

**The Hub records that an operation is working before it starts, and its end once it is decided.** The Hub records the run, with every operation pending, before it opens a connection. It records an operation as `working` before the operation starts. Once the operation is decided, after its verify, it records it as `completed`, `failed`, or `skipped`, with its detail. The detail is redacted as the Agent redacts it, and also against every secret value the run carries, such as the bootstrap password and the credentials the run pairs the Node with, so the record never holds one. Failures skip and stop as in a pushed run: an operation that requires a failed one is skipped, naming it, and a failed attended or barrier operation skips every operation not yet started. An operation whose connection the Hub cannot open fails, naming why: the machine offers a host key that is not pinned, the login is refused, or the Hub has no build for the machine's target. The run ends when every operation is decided.

**The Hub carries out one run at a time on a machine, and ends a stopped run when it next adopts that Node.** The Hub holds a lock for each machine while it carries out a run there, and the operating system releases the lock when the Hub's process ends. When the Hub next adopts a Node, before it carries out the run, it ends any run of that Node's that it stopped carrying out without ending the record, as when its process was killed. An operation of that run that was `working` is failed, naming that the Hub stopped while it was working, and a declared action in that state has its outcome recorded as unknown. Every other operation not yet decided is skipped, naming that the Hub stopped. This follows what an Agent's start does with the runs it held, without the cases that turn on the Agent's log.

## Left to later records

This record settles runs that the Agent carries out with its built-in formulas, and runs the Hub carries out itself. It leaves the rest of [ADR-0031](0031-the-hub-plans-and-pushes-runs-of-operations.md) to the work that first needs it:

- Operations the Hub carries out itself over SSH sit in the same run as operations an Agent carries out.
- The Hub redacts all detail again, against the secret values it holds, before recording it ([ADR-0009](0009-the-hub-holds-secrets-and-extensions-declare-them.md)).

The Hub can push a network barrier and verify it during the run under [ADR-0056](0056-network-recovery.md). Until the store of [ADR-0009](0009-the-hub-holds-secrets-and-extensions-declare-them.md) exists, the Hub delivers no secrets named by declarations in a run it pushes. The one-run password of [ADR-0050](0050-authorize-sudo-for-one-apply-run.md) travels separately from those inputs. The executor must exclude it from detail before recording or reporting anything, even if a program echoes it. Adoption, a run the Hub carries out itself, pairs the Agent through the exchange of [ADR-0053](0053-an-operator-approves-an-agents-pairing-request.md), so no credential crosses its SSH connection. Of the secrets it holds, its SSH key never reaches a Node, and a Hub credential reaches only its own Agent, which checks it by its hash and never writes it or hands it to a formula, so no detail from an Agent can carry them; the Hub records a pushed run's detail as the Agent redacted it. Every run the Hub pushes uses the Agent's built-in formulas.

## Considered options

- **Statuses as a field of every report.** Every report would carry each held run's statuses and detail again, until the Hub held them. The Agent would need its own record of what the Hub holds, which [ADR-0043](0043-the-agent-reports-its-state-shift-log-and-the-hub-answers-with-what-it-holds.md) rejected for entries.
- **A separate call for statuses.** This adds a second delivery path beside the report, with its own store for what the Hub has not received, and its own retry.
- **A separate store of the runs the Agent holds.** Its state would have to agree with the log through crashes and restores. The log already holds every acceptance and every status, in order.
- **Starting an operation before the Hub holds its `working` entry.** Runs would go on while the Hub is unreachable. But a restore that lost the entry would hide that the operation ran, and a declared action could run twice.
- **Pushing again when a push got no answer.** After a restore, the Agent cannot tell a second push from a first, so it could carry out the run twice. A withdrawal never carries anything out.
- **Settling a push that got no answer from the end of the Agent's log.** The Hub can read a report the Agent built before the push after the push itself. That report would show a log without the acceptance, and the Hub would skip operations the Agent was carrying out.
- **Capturing after each operation.** Node state would be fresher at every step, at the cost of one capture per operation, and a capture can take minutes. A formula's name does not name the capture provider it changes.
- **Folding an operation's desired state into the Node's state.** This makes a second form of Node state beside what capture found, which would have to match capture exactly.
- **Logging `pending` for every operation at acceptance.** This writes one entry per operation of every run, saying what the acceptance already says.
- **Resuming a run after a restart.** The Agent would have to keep each operation's inputs on disk, and they can carry secret values.
- **Copying undelivered statuses into the new log when the Agent moves its log aside.** Statuses from a forked log would enter a log that never held their runs' acceptance. The Hub already knows every operation that may have run, from its `working` entry.

## Consequences

- The run call, the withdrawal, their answers, and the `run` and `operation` entry kinds are part of the API between the Hub and the Agent, and grow only by adding.
- An operation waits for one report and its answer before it starts, and a run waits while the Hub cannot be reached.
- A restart, for any reason, including the update call's, ends every run the Agent held, and the Hub plans their unfinished operations again, except a declared action whose outcome is unknown. A completed operation whose status the log kept keeps it.
- A log moved aside, after a conflict or when an Agent is brought back to an earlier version, takes with it the statuses the Hub had not received, completed ones included. The Hub records those runs as lost. An operation that was working is failed, or recorded as unknown for a declared action, and is planned again unless its outcome is unknown. Its formula's check then completes it with nothing changed when it had already reached its desired state. Its detail is gone.
- A restore that loses an entry the Hub holds is noticed at the Agent's next report, as [ADR-0043](0043-the-agent-reports-its-state-shift-log-and-the-hub-answers-with-what-it-holds.md) sets. One that loses an acceptance or a withdrawal the Hub learned only from its answer is noticed when the Agent next logs something in its place, or when the Node's log changes; until then the Hub keeps the run as it recorded it, accepted and not ended, or withdrawn.
- An operation that was waiting for the Hub to hold its `working` entry when the Agent stopped never ran. The Hub can tell so only when it first holds that entry in the same report as the failure; otherwise a declared action in that state is recorded as unknown, and a person settles it.
- A restore of the Agent's memory as well as its state, such as a virtual machine snapshot taken with its memory, resumes a process that may already have the Hub's leave to start an operation, and it can carry the operation out again. No rule here prevents that; a restore that starts the Agent afresh does not have it.
- An Agent's log holds a few entries for each operation it carries out, and grows with them.
- Once the Hub holds a run's `ended` entry, it holds what the capture before it logged. A capture that was abandoned logged nothing, and the Node's state then waits for the next one.

## Changelog

- 2026-12-02: Added the section on a run the Hub carries out itself, for adoption ([ADR-0033](0033-the-hub-makes-a-machine-a-node-over-ssh.md)). Such a run is recorded apart from pushed runs, and a run that mixes the Hub's operations with an Agent's is still left to later records.
- 2026-12-11: It stays proposed: no barrier the Hub verifies holds a pushed run, and no run mixes the Hub's operations with an Agent's. A fleet writes no formulas, so no run is pinned to a bundle; declared actions rest on ADR-0047.
- 2026-12-13: The push can carry authorization that never enters the state-shift log. The outcome survives replay. See [ADR-0050](0050-authorize-sudo-for-one-apply-run.md).
- 2026-12-14: Adoption no longer hands the Agent a pairing bundle. It runs the Agent's `pair --no-wait`, approves the pairing request with the pairing code it reads over the pinned SSH connection, and runs `pair` again to finish, so no credential crosses that connection ([ADR-0053](0053-an-operator-approves-an-agents-pairing-request.md)). A Node an operator pairs keeps the address `node approve --agent-url` gave, or none.
- 2026-12-14: The run call and the withdrawal travel over the Agent connection, with the answers this record sets, and the Hub keeps no address for an Agent ([ADR-0054](0054-the-hub-calls-an-agent-only-over-the-agent-connection.md)). A push never reached the Agent when the Hub held no connection open for calls for the Node. A Node whose Agent connection names another version than the Hub's gets no run.
- 2026-12-15: Defined activity for pushed work and independent attempts, interruptions and holds.
- 2026-12-15: Serialize delegated upgrades with acknowledged runs and record attempts locally.
- 2026-12-16: An Agent restart or log change does not interrupt native scheduled occurrences. Match results by occurrence identity. See [ADR-0055](0055-scheduled-jobs-and-occurrences.md).
- 2026-12-17: A pushed run may include a network barrier. The Agent logs changing and checking before the Hub releases the rest. See [ADR-0056](0056-network-recovery.md).
