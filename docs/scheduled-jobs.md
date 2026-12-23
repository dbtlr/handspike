# Schedule a command on a Node

Put `jobs.yaml` in a [Fleet scope](fleet-configuration.md#select-scopes-with-tags).
The scope selects the Nodes. A named recipe can also declare jobs. Such a job
waits for what its references require, such as an executable that the recipe
writes. See
[Schedule a job from a recipe](fleet-configuration.md#schedule-a-job-from-a-recipe).
A narrower declaration replaces the entire job,
including its account and schedule. Resolve a disagreement between tags by
declaring the job at Node scope.

For example, this job records a local report every weekday at 08:15 and
16:15. It uses the managed account while its user environment is available.

```yaml
report:
  command: /usr/local/bin/report
  args: ["--compact"]
  schedule:
    at: ["08:15", "16:15"]
    weekdays: [mon, tue, wed, thu, fri]
  log: ~/report.log
```

Use a lowercase letter first and up to 47 more lowercase letters, digits or
hyphens. Give the absolute path of an installed program. Each item in `args`
is a literal argument. No shell expands it. Keep secrets out of the command
and arguments. They are visible in the plan and stored with the schedule.

Both output streams append to the same local file. Its parent must exist
and the selected account must be able to write there. Use an absolute path
or, for the managed account, a path under `~/`. A new log is private to that
account. The job fails if it cannot open the log. Provide local rotation
when needed.

## Choose when it runs

Times use the Node's clock and time zone. Use distinct quoted 24-hour times.
Omit `weekdays` for every day. The names run from `sun` to `sat`. A repeated
minute at the end of daylight saving time counts once, at its first occurrence.
The spring jump omits nonexistent times. Alternatively use
`schedule: {everyMinutes: 15}` for minutes 00, 15, 30 and 45 of each hour.
Use a positive whole number that divides 60.

Handspike installs a native launchd job on macOS or a systemd service and
timer on Debian. The scheduler invokes a local runner at minute intervals.
The first invocation within a scheduled minute can start the command.
The runner needs the system Perl and a named time zone. Use a zoneinfo
link for `/etc/localtime`. The scheduler does not inherit the Agent’s
`TZ` setting. A lost Hub connection does not stop it.

- A job starts tracking at installation. By default, the runner reports
  missed times on return and waits for the next scheduled time.
- Set `catchUp: true` to run once for the latest missed time. Older missed
  times remain in history.
- If a job is still running at its next scheduled time, that time is
  skipped for overlap, even with catch-up enabled.

After a reboot, a start with no finish record has an `unknown` outcome.
For example, a job starts at 09:00 and the Node returns at 09:22. The
runner cannot tell whether the command was still active at 09:15. With
`catchUp: true` it runs once for 09:15. Otherwise it reports 09:15 as
missed and waits for 09:30. Enable catch-up only if repeating work is safe.

The new time zone applies from the first undecided minute the runner
observes it. A change during a command cannot rewrite its start.
If the Node sleeps through a change, the previous zone still determines
which times came due before that minute. Catch-up can run the latest
of those times. Moving the clock forward by changing zones cannot create
a missed start under the new clock.

After upgrading, review the plan and apply it to replace older runners.
Keep the zone fixed until the reinstall succeeds. Older runners can start
a job retroactively when the zone changes. The Hub keeps their history.

## Choose the account and approve changes

The default `availability: session` uses the managed account's login
environment. On macOS this requires a desktop session. On Linux it requires
a reachable systemd user manager. Handspike leaves lingering as configured.
For execution without a login, set `availability: unattended`. Installing
or removing this system schedule needs [one-run sudo](fleet-configuration.md#authorize-one-apply),
or a Node with [full passwordless sudo](fleet-configuration.md#use-full-passwordless-sudo).
The command still runs as the managed account unless you specify `account`.

This example needs a separately approved recurring command as root.

```yaml
backup:
  command: /usr/local/sbin/backup
  args: ["--daily"]
  availability: unattended
  account: root
  log: /var/log/backup.log
  schedule: {at: ["02:00"]}
  catchUp: true
```

A named account must exist on the Node and requires unattended availability.
Wait for a check-in after declaring the job so the Agent can verify the
account. Check that the selected account controls its program, inputs and
log. Approval covers future invocations of the named program, including
after another tool replaces it.

1. Run `handspike plan --sudo --approve-jobs`. Review the account, command,
   arguments, times, log and all other changes in the selected run.
2. Pass the plan's digest to
   `handspike apply --sudo-stdin --yes --approve-jobs --digest <digest>`.
   Pipe the password privately to standard input. On the Hub use
   `handspike-hub node plan node-a --fleet <checkout> --sudo --approve-jobs`
   and `handspike-hub node apply node-a` with the same apply options.
3. If the plan changes, review it again. Neither a password nor `--yes`
   supplies approval for a recurring command. Creating, changing or
   reinstalling a named-account job needs a fresh reviewed digest. The
   scheduled process receives no sudo password.

On a Node with full passwordless sudo, leave out `--sudo` and `--sudo-stdin`.
In an apply, a named-account job still needs `--approve-jobs` and the reviewed
digest.

An operator starts every schedule change, including one to a managed-account
job. Either an apply delivers it, or a
[procedure's rollout stage](procedures.md#roll-out-declarations-in-a-stage)
that lists the job. The digest of the procedure's plan then approves the
change, for a named-account job too, with no `--approve-jobs`. The plan marks
each job it would change. A procedure carries no sudo password, so a system
schedule needs a Node with full passwordless sudo. If the Node was away for
an apply or for a procedure's last stage, apply to the Node after it
reconnects: catch-up never changes a job. Check the
[latest occurrence and activity history](activity.md#check-a-scheduled-job).
The Hub waits for evidence before calling a time missed. It never receives
command output.

A change to a job that is running fails, and the old schedule stays on. Apply
again when the command ends. A change also fails, and leaves the old schedule
alone, when another definition is in its place.

Otherwise the change turns the old schedule off, removes it, and then installs
the new one. If the system refuses to remove the old schedule and it is still
active, the change turns it on again. A start that came due in between follows
the job's `catchUp` setting. If the change fails once the system has begun to
remove the old schedule, no schedule starts the job until you apply again.
`handspike-hub node jobs` then gives the job the status `not-scheduled`, and
`handspike state` on the Node names it. Check each changed job after the apply.
Catch-up never repairs a job.

## Withdraw a job

Remove it from the effective recipe and inspect the plan. Apply to stop future
starts, also when the job is running. A job that a procedure's stage lists is [held until the stage releases
its removal](procedures.md#what-a-listing-holds). When you delete the only
declaration of a job that a stage lists as `job: <name>`, take that entry off
the list in the same edit. Remove the stage too when the job was its only
entry, and the procedure's file when that stage was its only stage. System
schedules need sudo
for removal. Only Handspike's own schedules are removed. An invocation already
running can finish. If removal reports that the job may still be active, apply
again after it ends to finish unregistering the schedule. Check for verified
absence on the Hub. Until then, assume the old schedule may still run. Logs
and history survive withdrawal.
