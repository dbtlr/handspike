---
type: adr
title: "ADR-0055 - Native schedulers run declared jobs and the Agent reports each occurrence"
description: "A job is a maintained schedule. Its occurrences are local work whose results reach the Hub through the Agent's log."
status: proposed
created: 2026-12-16
modified: 2026-12-16
---

# ADR-0055 - Native schedulers run declared jobs and the Agent reports each occurrence

## Context

A backup can run while the Hub is unreachable. An installed schedule tells the operator nothing about whether last night's backup ran. Reapplying a recipe on every due date would also make the job depend on connectivity.

## Decision

### Declare a schedule

A job is one declaration in the scheduled jobs lane under [ADR-0047](0047-the-core-owns-primitives-lanes-and-composition-never-policy.md). Put a map of names to jobs in `jobs.yaml` in the [usual scopes](../fleet-configuration.md#select-scopes-with-tags). A name identifies a job on one Node. Narrower declarations replace whole jobs. Conflicting peer tags need a Node choice. For example, this scope requests two jobs.

```yaml
backup:
  command: /usr/local/bin/backup
  args: ["--daily"]
  schedule:
    at: ["02:00", "14:00"]
    weekdays: [mon, wed, fri]
  availability: unattended
  catchUp: true
  log: /var/log/backup.log
  account: root
sync:
  command: /usr/local/bin/sync-cache
  schedule:
    everyMinutes: 15
  log: ~/.local/state/sync-cache.log
```

Use an absolute executable and a list of literal arguments (empty by default). The scheduler does no shell expansion. Use an absolute log path or a home-relative one for the managed account. Keep private data out of declarations. Reject malformed names, paths, unknown fields and ambiguous schedules.

Use the Node's local clock. Choose distinct HH:MM times on all days or the named weekdays, or a positive whole number of minutes dividing 60, aligned to minute zero each hour. Count a repeated local minute once at its first occurrence and omit a nonexistent minute. A change of time zone applies going forward. Start tracking when installation succeeds. Never backfill the time before installation.

### Keep the clock of each installation

Save the Node's named time zone when enabling the schedule. Under the journal lock, the runner samples the zone before checking due times and again when a command finishes. A different zone takes effect at the start of the first UTC minute the runner observes it in that is still open. A minute is closed once the runner has checked it in this invocation, recorded a zone change in it or recorded an occurrence, start or finish through it. If a command starts and finishes in the same minute, a change seen at finish waits until the runner observes a later open minute. Never move a recorded boundary backwards.

Use the previous zone up to that boundary, including through sleep. Apply the usual catch-up and overlap rules across the whole interval. For example, a 10:00 job enabled at 09:00 UTC in Los Angeles in December has no occurrence when the runner first sees UTC at 13:00 UTC. If it first sees UTC at 19:00 UTC instead, 18:00 UTC was due under Los Angeles time. Daylight saving changes within a zone follow that zone's calendar and create no boundary.

Keep a separate append-only zone history for each installation. Save a change durably before recording any occurrence that depends on it, even when nothing is due. Only the job account writes changes. Recover an incomplete final write under the same lock. Never guess a missing initial zone or use a damaged history to start work.

The Agent includes the initial zone and ordered changes (UTC minute and zone name) with the installed schedule in the jobs capture. The Hub uses this history for that installation, including after a delayed report or a change of Agent log. Between reports it projects the last known zone forward. A zone change alone produces no occurrence or activity entry.

Keep reading older installations and their evidence. Until replaced, use the earlier Hub rule for those installations, applying each zone from the first Agent observation and the earliest known zone back to installation. Plan an attended reinstall even for an unchanged declaration. The new installation starts its own history and keeps the old evidence separate.

### Plan, authorize and apply

The Hub compares the effective declaration to observed installation and registration. The Agent verifies the native state after changes and checks drift. An unreadable observation cannot prove absence. A failed command does not mean its schedule needs reinstalling. Respect the existing formula and protocol version checks. Hold work the Node cannot support and say why. A job cannot take over an unrelated scheduler entry.

The default account is the managed account. The default availability, `session`, relies on the account's user environment. It makes no promise after logout. `unattended` requires operation without a login. Use launchd on macOS and systemd timers on Linux. Check the requested account and availability together. If the combination is unavailable, hold it rather than substituting another account or availability. For example, a Mac with no desktop session cannot load a login job. A job as root can use an unattended system schedule. Never enable a broader login policy silently.

Every operation that installs, changes, reinstalls or removes a schedule is attended under [ADR-0004](0004-operations-are-routine-unless-marked-attended.md), including for the managed account. A report that continues an earlier apply holds it for a fresh operator apply. An approved change that never reached an offline Node needs another apply.

Show the operator the exact job changes before apply. Use [one-run sudo](0050-authorize-sudo-for-one-apply-run.md) when installation or removal requires it. To create, change or reinstall a job as any other account, including root, additionally require `--approve-jobs` and the digest of the plan previewed with that choice. Bind the choice, effective account, command, arguments, log, availability, schedule and catch-up behavior to the reviewed plan under [ADR-0046](0046-a-cli-request-acts-on-its-own-node-and-apply-pushes-the-plan-it-showed.md). A changed plan needs fresh review. A general sudo approval, a report or a retry cannot supply the opt-in. Keep existing grants. Never persist the password or give it to a scheduled process.

This decision narrows three statements in ADR-0046 for privileged job approval. The digest includes the recurring job approval choice. An apply request with that choice must supply a matching digest even where a digest is otherwise optional. Neither apply command may use `--yes` to generate that approval from an unseen plan. The operator must supply `--digest` from the preview. Ordinary applies keep their existing rules.

Approval installs the recurring command. Unchanged installations continue locally without further prompts. Protect privileged scheduler definitions and execution material from modification by the managed account. Never run the managed account's copy of the Agent as root. The selected account needs access to its command and log. A change to an installed job must retire the old schedule without allowing two copies to run.

Plan removal when a job drops out of the composed recipe. Only remove schedules Handspike installed. On apply, prevent future starts, allow the active invocation to finish and preserve logs and history. Until removal is verified, show that the old job may still run, including when approval or connectivity is missing. A configuration edit alone never stops work on a Node.

### Account for each occurrence

Distinguish the Hub run that installs a schedule from an occurrence of the command. The native scheduler triggers work locally. Identify an occurrence by Node, job, installation and scheduled time. A repeated trigger cannot start the same occurrence twice. An unavailable Hub has no effect on local execution.

- Run at most one invocation per Node and job. A due time during an active invocation is skipped for overlap, even with catch-up enabled. Never queue it.
- On returning after sleep or another interruption, skip and report missed times by default. With `catchUp: true`, run once for the latest missed time and preserve the earlier misses. Record the original due time separately from actual start and finish.
- Keep both output streams at the declared destination on the Node. Report only structured evidence including identity, times, outcome, exit code or signal when known and a bounded Handspike reason. Do not copy command output into reports, diagnostics or the activity audit log.

Use the [state-shift log](0043-the-agent-reports-its-state-shift-log-and-the-hub-answers-with-what-it-holds.md) and the [activity audit log](../activity.md) for durable ordered replay. Preserve distinct occurrences even when results match. A repeated report adds no duplicate. An occurrence grants no authority to start a Hub run. Keep job evidence separate from package versions and operator operation statuses.

An occurrence has its own kind of evidence. The independent attempt rules in ADR-0043 and ADR-0044 apply to work the Agent starts itself. Native jobs survive an Agent restart. Neither startup nor a change of log identity interrupts them. Match late outcomes by occurrence identity across logs. Misses and skips for overlap enter the audit without a start.

Expose current job status on the Hub alongside recorded activity. Use the last verified schedule and its installation’s zone history, falling back to Agent observations for older installations, to show a due occurrence as awaiting report. An Agent-confirmed absence of a start establishes a miss. Silence alone never does. Preserve started, completed, failed and overlap outcomes. If evidence was lost or an outcome cannot be established, show unknown. Reconcile a late result to its original occurrence. After a schedule change keep the earlier history separate. Handspike reports these facts. Alerting stays with [Heimdall](0012-handspike-changes-nodes-and-heimdall-watches-them.md).

## Consequences

An operator can check a disconnected Node's last known schedule and results, but must wait for evidence to know what happened while it was away. A local log is needed for detailed diagnosis. A late backup is a choice the fleet makes per job. No burst of queued invocations follows a long sleep.
