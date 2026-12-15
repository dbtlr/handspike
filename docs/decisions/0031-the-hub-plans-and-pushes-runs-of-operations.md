---
type: adr
title: "ADR-0031 - The Hub plans each change and pushes it to the Agent as a run of operations"
description: "The Hub turns configuration and a Node's recorded state into a run of typed operations with prerequisites. The Agent, or the Hub over SSH, works the run as a queue and reports each operation's status, with redacted detail, as it changes. A Node the Hub cannot reach is recorded as behind and planned for when it returns."
status: proposed
created: 2026-11-25
modified: 2026-12-13
---
# ADR-0031 - The Hub plans each change and pushes it to the Agent as a run of operations

## Context

The Hub holds the Fleet configuration and the recorded state of every Node ([ADR-0001](0001-one-hub-and-an-agent-on-every-node.md), [ADR-0003](0003-observed-state-and-history-live-in-the-hubs-database.md)). Something has to turn the two into changes on a Node, and an operator or an Orchestrator has to be able to watch those changes happen and see what went wrong. The code copied from `hq` plans and applies in one process on the machine it changes, and reports only a final result.

## Decision

**The Hub plans.** Its planner composes a Node's configuration and compares it with the Node's recorded state. The difference becomes a **run**: the operations the Hub carries out on one Node together. Each operation names the formula that carries it out and the inputs that formula needs ([ADR-0032](0032-operations-are-carried-out-by-formulas.md)). A request for a single change, such as setting one git configuration key, is a run of one operation. A Satellite's changes form runs the same way ([ADR-0016](0016-a-satellite-has-no-agent-and-the-hub-acts-on-it-directly.md)).

**Each operation has one executor.** The Node's Agent carries out the operations its privilege covers, and those an operator authorizes for one run ([ADR-0050](0050-authorize-sudo-for-one-apply-run.md)). The Hub carries out over SSH the operations that cannot run through the Agent, such as making a machine a Node, and those a Node's declaration or a pattern gives it, such as changes to SSH access and locking a server down ([ADR-0033](0033-the-hub-makes-a-machine-a-node-over-ssh.md), [ADR-0047](0047-the-core-owns-primitives-lanes-and-composition-never-policy.md)). Both kinds can sit in one run, under the same statuses and rules.

The Agent never sees the Fleet configuration. It receives operations, which state the desired state of one thing each, or a declared action's command, and its Node's capture scope, which tells it what to capture, and its check-in interval ([ADR-0043](0043-the-agent-reports-its-state-shift-log-and-the-hub-answers-with-what-it-holds.md)).

**The planner gives each operation its prerequisites.** A prerequisite names another operation in the same run: linking a workspace, for example, requires the operation that installs mise.

**A run is worked as a queue, and every change of status is reported.** An Agent works one run at a time, in order; a run pushed while another is working waits behind it. After a barrier that the Hub verifies, such as a firewall or tailnet change ([ADR-0033](0033-the-hub-makes-a-machine-a-node-over-ssh.md)), the Agent starts nothing more in the run until the Hub's check passes and the Hub releases the rest. Each operation is in one of five statuses.

| Status | Meaning |
|---|---|
| pending | The operation is in a run and has not started. |
| working | It is being carried out, or the Agent is about to carry it out once the Hub holds this status ([ADR-0044](0044-the-hub-pushes-a-run-in-one-call-and-the-agent-logs-each-status.md)). |
| completed | The desired state holds, whether anything was changed or it was found already true. |
| failed | The desired state could not be reached. |
| skipped | It was not tried, because a prerequisite failed or the run stopped. |

Every status can carry detail. Today that is the output of the programs the formula ran and what its probes found. An Agent that is an AI harness could later explain what it did in the same place. Detail is redacted before it is recorded: every secret value delivered for that Node or Satellite is removed wherever it appears, and so is what capture redacts ([ADR-0048](0048-whole-file-capture-keeps-hashes-and-metadata.md)). An Agent redacts before the detail leaves the Node, and the Hub redacts all detail again, against every secret value it holds, before it records it, so no secret value reaches the Hub's records ([ADR-0009](0009-the-hub-holds-secrets-and-extensions-declare-them.md)). The Hub records every status and its detail, so an operator or an Orchestrator can follow a run and spot anything unusual.

**A failure skips only what depends on it.** When an operation fails, every operation not yet decided that depends on it is marked skipped, naming the failed one as the reason, and the operations that do not depend on it carry on. Two kinds of operation stop the whole run when they fail, and the rest is reported as skipped:

- an attended operation ([ADR-0004](0004-operations-are-routine-unless-marked-attended.md));
- an operation the planner marks as a **barrier**, such as one that locks a machine down, after which nothing else should run on a machine in an unknown state.

**Operations run only what was written down beforehand.** Every operation names a formula, and runs only what that formula, or a declared action in the released configuration ([ADR-0047](0047-the-core-owns-primitives-lanes-and-composition-never-policy.md)), states. No request can hand the Hub a command to run. An Orchestrator that needs one reaches in over SSH itself.

**A plan starts when someone asks for the change.** The Hub plans for a Node when an operator applies to it. Once releases exist, a release asks for the change on every Node it reaches ([ADR-0002](0002-handspike-acts-only-on-upstream-configuration.md)). A report from an Agent never starts a change nobody asked for: it tells the Hub the Node's state and that the Node is there, and when the Node is behind it lets the Hub finish the change it owes. Drift a Node reports while it is not behind is recorded and stays until someone asks for a change. This is not the explicit-applies-only design that [ADR-0001](0001-one-hub-and-an-agent-on-every-node.md) rejects: once a change is asked for, the Hub delivers it to every Node it reaches without being asked again, when each Node is there. The Hub plans from the Node's composed configuration and the state the Node last reported, compared in the form of [ADR-0039](0039-a-native-tool-gets-the-declared-value-and-paths-compare-in-one-form.md) with the home folder the Node reports ([ADR-0043](0043-the-agent-reports-its-state-shift-log-and-the-hub-answers-with-what-it-holds.md)). It makes no plan, and says why, for a Node the Fleet configuration does not declare, a Node that has reported no home folder, a Node whose reported platform is not its declared operating system, a Node whose current log has not yet reported every capture source's result, and a Node whose latest capture of a source failed, since what that source covers would read as missing.

**A Node is behind until its planned changes complete.** When the Hub cannot reach a Node, it records that the Node is behind and queues nothing to push later: a run whose push never reached the Agent is recorded and ended as refused, with none of it carried out. The same holds for operations that failed, were skipped, wait to be attended, or are held back because the Agent lacks their formula: the Node stays behind for them, and the Hub plans them again. The Hub records the Node as behind before it records a run for it, and the Node stops being behind only when a plan made after that finds nothing left to do. When the Agent next checks in, it replays what changed while it was away ([ADR-0003](0003-observed-state-and-history-live-in-the-hubs-database.md)). The Hub then plans from that fresh state, pushes the run, records each operation's status as it changes, and records the Node's new state from the capture the Agent makes before the run ends ([ADR-0044](0044-the-hub-pushes-a-run-in-one-call-and-the-agent-logs-each-status.md)). While a run for a Node is pending or working, a check-in plans nothing new for it, and an apply asked for then pushes nothing: the Hub says so and records the Node as behind, so the change follows once the run has ended. The Agent's state-shift log carries each run it accepted and every status the Agent gives, so its reports tell the Hub which runs it holds, and at every start the Agent ends the runs it held ([ADR-0044](0044-the-hub-pushes-a-run-in-one-call-and-the-agent-logs-each-status.md)). A run the Agent accepted whose acceptance is no longer in the Node's log, for example after a restore from a snapshot, and that the Hub does not hold as ended, is lost: its operations that may have run are marked failed, so they are planned again; operations the Hub carries out itself are tracked by the Hub, not by the Agent's log. A declared action in such a run that may have run, and whose outcome the Hub does not hold, has no desired state to check, so its outcome is recorded as unknown and it runs again only when someone asks. A run that the Agent reports it ended, at a change of its version or any other start, is not such a run: each of its operations takes the status the Agent reports ([ADR-0040](0040-the-hub-brings-every-agent-and-cli-to-its-version.md)). When a run ends, the Hub plans again and pushes nothing then: when nothing is left to do, the Node is no longer behind. Otherwise what the run left, whether an operation that failed or was skipped or a release made during the run, is pushed at the first report the Hub hears at least half of the Node's check-in interval after the run ended. The wait counts from when the Hub recorded the run's end, a lost run's included, and it holds for every run of the Node, however the run ended. That report is as a rule the Node's next scheduled check-in or the one after, not as soon as the run ends. The Hub cannot tell a scheduled check-in from a prompt report, and an Agent reports again within moments of ending a run, so the wait is counted in time. The wait does not hold an apply whose push never reached the Agent after that end: none of it was carried out, so the Hub finishes it at the Node's next report, as it would have pushed it at once had the Node been there. The exception is a declared action whose outcome is recorded as unknown, which runs again only when someone asks.

**A known need for sudo waits for an authorized apply.** The Hub holds that operation and its dependents while it finishes independent work. When a program first reveals the need during a run, the Hub remembers it before planning again. Only successful completion in an authorized run clears the discovered need ([ADR-0050](0050-authorize-sudo-for-one-apply-run.md)).

**An operation is sent only to an Agent that can carry it out.** An Agent reports the formulas it holds ([ADR-0032](0032-operations-are-carried-out-by-formulas.md)). An Agent that is not at the Hub's version of handspike receives no run until the Hub has brought it to that version ([ADR-0040](0040-the-hub-brings-every-agent-and-cli-to-its-version.md)). An operation whose formula, at the version it names, the Agent lacks is not sent, and neither is any operation that depends on it, directly or indirectly. Operations that do not depend on it proceed. The Node stays behind for the ones held back, and the plan names the formula they wait on.

**A run uses the formulas of the Hub's version.** The Hub pushes a run only to an Agent at its own version ([ADR-0040](0040-the-hub-brings-every-agent-and-cli-to-its-version.md)), so every operation in it is carried out with the formulas that version holds.

## Considered options

- **The Agent pulls a desired-state version and converges on its own.** The Hub cannot direct a change or see its progress, and a request that is not a configuration change, such as reading state now, has no way to reach the Agent.
- **The Agent plans from configuration.** Every Node would need the Fleet configuration, and the secrets it names, to plan.
- **Queueing the planned run for an offline Node.** It is planned from state that may have moved, and the Agent would learn it is stale only when operations fail.
- **Stopping a run at its first failure.** It is the simplest rule to predict, and one broken tool would hold back every unrelated change.

## Consequences

- Planning needs only the Hub's checkout and its database, so a plan can be shown before anything is sent.
- A run's record on the Hub is the answer to "what happened on this Node", step by step, whoever carried each operation out.
- The Hub plans failed operations again. An operation held for sudo can appear in every plan without being tried again until an operator authorizes it.
- The run and status schemas are part of the API between the Hub and the Agent.

## Changelog

- 2026-11-30: Planning also reads the Hub's cache of outside sources, from [ADR-0036](0036-outside-skills-and-harness-plugins-come-from-a-pinned-commit.md).
- 2026-11-30: An Agent not at the Hub's version receives no run until it is brought to it, an operation names its formula's version, and an Agent that starts at a new version ends the runs it held, from [ADR-0040](0040-the-hub-brings-every-agent-and-cli-to-its-version.md).
- 2026-12-01: The Hub plans and pushes no run to a revoked Node until it is paired again ([ADR-0042](0042-bearer-credentials-and-the-hub-pairs-and-revokes-a-node.md)).
- 2026-12-02: Statuses travel in the Agent's state-shift log, the Agent ends the runs it held at every start, a lost run is one whose acceptance is no longer in the Node's log, and the Node's state is captured when a run ends, from [ADR-0044](0044-the-hub-pushes-a-run-in-one-call-and-the-agent-logs-each-status.md).
- 2026-12-02: As built, a status carries detail once the operation ends in it: completed, failed, or skipped. A pending or working status carries none ([ADR-0044](0044-the-hub-pushes-a-run-in-one-call-and-the-agent-logs-each-status.md)).
- 2026-12-07: The Agent also receives its Node's capture scope, from [ADR-0043](0043-the-agent-reports-its-state-shift-log-and-the-hub-answers-with-what-it-holds.md).
- 2026-12-07: A plan starts when an operator applies, and a report only lets the Hub finish a change that is owed. The Hub makes no plan from state it cannot trust, records a Node as behind before it records a run, pushes nothing for an apply asked for while a run is pending or working, and pushes what a finished run left at a report at least half a check-in interval after the Hub recorded the run's end. It also makes no plan while a provider's latest capture is failed.
- 2026-12-09: The Agent also receives its Node's check-in interval, from [ADR-0043](0043-the-agent-reports-its-state-shift-log-and-the-hub-answers-with-what-it-holds.md).
- 2026-12-11: A capture source, not a provider, is what a Node reports a result for, from [ADR-0043](0043-the-agent-reports-its-state-shift-log-and-the-hub-answers-with-what-it-holds.md).
- 2026-12-11: Which operations the Hub carries out over SSH is no longer a fixed list: beyond what cannot run through the Agent, a declaration or a pattern gives them to it, from [ADR-0047](0047-the-core-owns-primitives-lanes-and-composition-never-policy.md). Stated plainly that a run whose push never reached the Agent is recorded and ended as refused, which "keeps no planned run" left unclear. A fleet writes no formulas, so no fleet formula bundle is pushed or pinned to a run, and planning keeps no cache of outside sources. Declared actions rest on ADR-0047.
- 2026-12-13: Catch-up holds a discovered need for sudo and its dependents. See [ADR-0050](0050-authorize-sudo-for-one-apply-run.md).
- 2026-12-14: An apply whose push never reached the Agent is finished at the Node's next report, without the wait that follows a run's end ([ADR-0054](0054-the-hub-calls-an-agent-only-over-the-agent-connection.md)).
