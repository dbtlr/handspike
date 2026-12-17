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
| `operator` | Node, `run` and `subject` | The Hub pushed an apply or continued one after a report. The Agent logs `working` before waiting for the Hub's acknowledgment. It can only start the operation after that acknowledgment. |
| `agent` | Node, `log` and `attempt` | The Agent logged `started` locally. The start's sequence in its state-shift log identifies the attempt. It has no Hub run. |
| `job` | Node and the `name`, `installation` and `scheduledAt` in `occurrence` | The Node's scheduler handled a due time. Follow the occurrence across Agent restarts and log changes. |

`completed` means the check passed. The desired state may already have held.
`failed` means the operation did not complete. A failure may follow a partial
change. `interrupted` means an outcome was missing when the Agent restarted or
the Hub learned the log had changed. The reason says when the Hub knows the
operation never started. Otherwise check the Node before assuming what changed.
`skipped` means the operation was never tried. A start with no outcome yet may
still be waiting for the next report.

For a package upgrade, read `from` on the start and `to` on the outcome.
For example, `from: ["18.1"]` followed by `to: ["18.2"]` shows the earlier
observation and the verified version. A pushed operation uses the last package
capture available before the run. A `candidate` is a release the manager
reported. It may differ from what was installed. Missing fields mean the
versions were unknown or could not be reported within the bounds.

## Check a scheduled job

On the Hub, read the last verified job installations and the latest due time
for each, even while the Node is disconnected.

```sh
handspike-hub node jobs node-a
```

Use the same `--database` as for `node activity`. The command prints a JSON
array. Check `verifiedAt` and `registered` for when the Agent checked the
schedule and whether it found the expected registration. If a later capture
failed or the Agent started a new log without a fresh capture,
`observation: "unknown"` marks the earlier installation information. When
there is no verified installation to show and the Hub cannot establish
absence, the command fails. A verified empty schedule gives `[]`. When `enabled` is false, installation
did not finish or removal is underway. The Hub shows the job for recovery
without assigning new due times.

Treat every listed job as one that `mayStillRun`, even after deleting its
declaration. Apply the removal to prevent future starts. If a command is
still running, let it finish and apply again to unregister the schedule.
Then check that a fresh capture no longer lists the installation.

The Hub uses the zone history reported for each installation to find the
latest `scheduledAt`. A change takes effect in the first undecided minute the runner
observes it. A change during a command cannot rewrite its start. Until the next report the Hub assumes the last known zone still
applies. Older runners supply no zone history, so the Hub uses the Agent's
first observation of each change instead. Read `status` for that occurrence.

| Status | Meaning |
| --- | --- |
| `pending` | No time has come due since activation, or the schedule is disabled. |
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
`network:recovery` with source `operator`. A successful recovery check
changes its reason. After a failure, only the Agent's acknowledgement of
a newly approved release clears it.

An apply or its continuation records a hold when it leaves an operation out.
The Agent can also record a hold on independent work. Follow each source and
subject separately. `held` opens the hold. A change of reason, observed
versions or candidate gives `hold-changed`. Repeated observations add nothing.
`cleared` names the previous reason. A clearance alone does not mean an upgrade
succeeded. Reading a plan and checking for local drift add no activity.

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
Node through a CLI credential. Reasons follow [the redaction rules](decisions/0048-whole-file-capture-keeps-hashes-and-metadata.md).
Treat the output as operational history. It includes paths, package names and
failure information.
