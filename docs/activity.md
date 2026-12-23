# Read a Node's activity audit log

On the Hub, run the following with the same database as `handspike-hub serve`.

```sh
handspike-hub node activity node-a
```

The command prints the latest 100 entries as a JSON array, in the order the Hub
recorded them. It works while the Agent is disconnected or the Hub service is
stopped. A Node with no recorded activity gives an empty array. Use
`--database <file>` for a different Hub database and `--limit` for 1 to 500
entries. To read the previous page, pass the first entry's `position` to
`--before`. For example, if the first position is 241, run

```sh
handspike-hub node activity node-a --before 241 --limit 50
```

Positions may skip numbers. A page can split an attempt from its outcome.

## Follow an attempt

Every entry names the Node, the source, the subject, the event and its reason.
For packages, the subject includes the manager, such as
`packages.item:apt:example-tool`. Use `occurredAt` for when the event happened
by the recording program's clock and `recordedAt` for when the Hub learned of
it. A disconnected Agent may deliver many events together. Its clock can be
wrong, so follow `position` even when the times go backwards.

| Source | Match entries by | What happened |
| --- | --- | --- |
| `operator` | Node, `run` and `subject` | The Hub pushed an apply, continued one after a report, or sent a stage of a procedure or of its rollback. A `planned` entry names a change the run carries out ([Read what a run changed](#read-what-a-run-changed)). The Agent logs `working` before waiting for the Hub's acknowledgment. It can only start the operation after that acknowledgment. |
| `agent` | Node, `log` and `attempt` | The Agent logged `started` locally. The start's sequence in its state-shift log identifies the attempt. It has no Hub run. |
| `job` | Node and the `name`, `installation` and `scheduledAt` in `occurrence` | The Node's scheduler handled a due time. Follow the occurrence across Agent restarts and log changes. |

`completed` means the check passed. The desired state may already have held.
One exception: an absent script step whose producer is already absent
completes without running its check, and the reason names that producer
([Pass a result to another step](fleet-configuration.md#pass-a-result-to-another-step)).
`failed` means the operation did not complete. A failure may follow a partial
change. `interrupted` means an outcome was missing when the Agent restarted or
the Hub learned the log had changed, or that a program may still run
[past its time limit](fleet-configuration.md#what-happens-at-the-limit). The reason says when the Hub knows the
operation never started. Otherwise check the Node before assuming what changed.
`skipped` means the operation was never tried. A start with no outcome yet may
still be waiting for the next report.

For a package upgrade, read `from` on the start and `to` on the outcome.
For example, `from: ["18.1"]` followed by `to: ["18.2"]` shows the earlier
observation and the verified version. A pushed operation uses the last package
capture available before the run. A `candidate` is a release the manager
reported. It may differ from what was installed. Missing fields mean the
versions were unknown or could not be reported within the bounds.

## Read what a run changed

When the Hub records a run it pushes, from `node apply`, the CLI's `apply`
or the catch-up after a report, it records with the run, in the same
transaction, a `planned` entry for each change of the plan that the run
carries out. Each entry has source
`operator`, the `run`, and the operation that carries out the change as its
`subject`. Its `change` names the capture source as `provider`, the `action`
(`install`, `update`, `convert`, `move`, `monitor` or `remove`), the `item` and the `detail`, as
the plan names them. No one sees the plan of a catch-up, but its entries read
the same way. For example:

```json
{
  "source": "operator",
  "subject": "files.file:~/.config/tool/settings.toml",
  "event": "planned",
  "run": "0b3f7c52-6a3e-4c1e-9d55-2f0f6a1b8c4d",
  "reason": "The run carries out this change. The entries for its subject that follow give the outcome.",
  "change": {
    "provider": "files",
    "action": "update",
    "item": "~/.config/tool/settings.toml",
    "detail": "base/files/.config/tool/settings.toml; replaces the current file (backed up)"
  }
}
```

One operation can carry out several changes, so several `planned` entries can
share a subject. Follow the run and subject to that operation's `working`,
`completed`, `failed`, `interrupted` or `skipped` entry for the outcome. The
Hub records the `planned` entries before it sends the push, so a push the
Agent refused or never received still shows its changes, each followed by
`skipped`.

A stage of a [procedure](procedures.md) is a run too. Each of its steps gets a
`planned` entry with the provider `procedures`, the action `run`, and a `detail`
that names the stage and the procedure. Every entry of a step has a subject such as
`procedures.step:update-service.server.install`: the procedure, the stage and the
step. When a Node comes back after the procedure stopped, each step it had not
started is `skipped`, and the step it was running keeps its own outcome.

A stage's [rollback](procedures.md#roll-back) on a Node is a run as well. Each
down gets a `planned` entry with the provider `procedures`, the action `run`,
and a `detail` that starts with the rollback, the stage and the procedure, such
as `rollback of stage server of procedure update-service: run the down of
install (user, check as user)`. Every entry of a down has a subject such as
`procedures.down:update-service.server.install`, so a step's apply and its down
are told apart by the subject.

A stage that rolls out declarations logs the changes an apply would, with the
same subjects and providers. The `detail` of each `planned` entry starts with
the stage and the procedure, such as `stage clients of procedure
update-service: `. An operation that waits for its stage gets a `held` entry
when an apply or a catch-up finds it, with a reason that names the stage.

A change that is not in the run gets no `planned` entry: one the Hub cannot
apply, such as `missing` or `unmanaged`, and one whose operation the plan
held, which has its `held` entry instead and gets its `planned` entry with
the run that later carries it. Runs the Hub carries out itself over SSH, for
adoption, approved account and key changes and the update steps' reinstall,
record no changes.

The Hub records the plan's description of each change, never the operation's
inputs, so a file's content, a key's value and a script's commands stay out.
A job change is the exception: its `detail` writes out the job's declared
command, arguments and schedule, as the plan does. The `subject`, the `item`
and the `detail` pass the same redaction as an operation's detail, so a
`planned` subject matches the subject of the entries that follow. The
[redaction checks](../packages/engine/src/capture/redact.test.ts) cover
known credential shapes and values under sensitive names. Other secrets
can appear in the log. Keep secret values out of a job's declaration.

## Check a scheduled job

On the Hub, read the last verified job installations and the latest due time
for each, even while the Node is disconnected. The list also names each job that
the Node should have and does not hold.

```sh
handspike-hub node jobs node-a
```

Use the same `--database` as for `node activity`. The command prints a JSON
array. Check `verifiedAt` and `registered` for when the Agent checked the
schedule and whether it found the expected registration. If a later capture
failed or the Agent started a new log without a fresh capture,
`observation: "unknown"` marks the earlier installation information. When
there is no verified installation to show and the Hub cannot establish
absence, the command fails. A Node with no job, and none
missing, gives `[]`.

The status `not-scheduled` says that no schedule starts the job, so the Hub
assigns it no due times. `handspike state` on the Node names each such job.
Review the plan and apply again. The job is in one of these states:

- With `"enabled": false`, a change or an installation did not finish, or a
  removal is underway.
- With no `installation`, the Node holds nothing of a job that an apply still
  owes it, or that the Agent's latest drift check found gone. If you withdrew
  such a job, an apply has nothing to remove and the job stays listed. To clear
  it, declare the job again, apply, then withdraw it and apply.

Treat a listed job with `mayStillRun: true` as one that may still run, even
after deleting its declaration. Apply the removal to prevent future starts. If a command is
still running, let it finish and apply again to unregister the schedule.
Then check that a fresh capture no longer lists the installation.

The Hub uses the zone history reported for each installation to find the
latest `scheduledAt`. A change takes effect in the first undecided minute the runner
observes it. A change during a command cannot rewrite its start. Until the next report the Hub assumes the last known zone still
applies. Older runners supply no zone history, so the Hub uses the Agent's
first observation of each change instead. Read `status` for that occurrence.

| Status | Meaning |
| --- | --- |
| `not-scheduled` | No schedule starts the job. |
| `pending` | The job is turned on, and no time has come due since activation. `registered` says whether the scheduler holds it. |
| `awaiting-report` | The time has come due. The Hub has no evidence yet. |
| `started` | The command started. Its outcome has yet to arrive. |
| `completed` | The command exited successfully. |
| `failed` | The command failed. Check `exitCode` or `signal` in `occurrence`. |
| `missed` | The Agent confirmed the scheduled start was missed. |
| `overlap` | The previous invocation was still running, so this one was skipped. |
| `unknown` | A gap or the Agent's evidence leaves the outcome uncertain. A late result can settle it. |

Read `node activity` for previous occurrences, including earlier installations
of the same job. For a subject such as `jobs.schedule:backup`, the operator
entry covers the change to the schedule. A `job` entry covers one occurrence.
Compare `scheduledAt` to `startedAt` and `finishedAt` in `occurrence` for
the actual times. A miss or overlap has no start. Command output stays in
the declared log on the Node.

## Follow a hold

The Hub records the Node-wide [network hold](network-recovery.md) under
`network:recovery` with source `operator`. The entry names the `run` and the
`operation` that changed the network. The Hub can lack that run, as after a
restore. A successful recovery check changes the reason. After a failure, only the Agent's acknowledgement of
a newly approved release clears it.

An apply or its continuation records a hold when it leaves an operation out.
The Agent can also record a hold on independent work. Follow each source and
subject separately. `held` opens the hold. A change of reason, observed
versions or candidate gives `hold-changed`. Repeated observations add nothing.
`cleared` names the previous reason. A clearance alone does not mean an upgrade
succeeded. Reading a plan and checking for local drift add no activity.

## Follow a change of pairing

When a Node is paired again or revoked, the Hub records one entry under the
subject `pairing` with source `operator`. Its event is `replaced` or `revoked`.
Its reason says [what the Hub set aside](pairing.md#what-a-new-pairing-or-a-revocation-sets-aside):
the runs it stopped waiting for, by name, and each procedure it stopped or
kept. A first pairing has no entry.

## Coverage and recovery

The Hub starts the audit when it upgrades its database. It preserves earlier
state-shift entries and run records without guessing earlier attempts or holds.
New entries from older Agents can lack package versions. A retry after a lost
reply reuses the same log sequences, so the Hub records the batch once.
An Agent whose log is lost or moved aside can no longer replay what the Hub
never received. The Hub records a gap and interrupts open attempts from that
log. Native jobs can continue through that gap. Keep the Hub database with
its [backups](hub-store.md).

This command reads the Hub database locally. It grants no access to another
Node through a CLI credential. Reasons use the [same redaction as planned changes](#read-what-a-run-changed).
Treat the output as operational history. It includes paths, package names and
failure information.
