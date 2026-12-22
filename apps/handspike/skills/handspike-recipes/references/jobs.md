# Schedule a recurring command

Use a map of job names in `jobs.yaml`. A narrower scope replaces the entire
job. Resolve conflicting tags at Node scope. In this example the managed
account syncs its cache every quarter hour while its user environment is
available. A separate system schedule runs a report at 02:30 on weekdays
even when nobody is logged in.

`layers/base/jobs.yaml`:
```yaml
sync:
  command: /usr/local/bin/sync-cache
  args: ["--quiet"]
  schedule: {everyMinutes: 15}
  log: ~/sync.log
report:
  command: /usr/local/bin/report
  schedule:
    at: ["02:30"]
    weekdays: [mon, tue, wed, thu, fri]
  availability: unattended
  catchUp: true
  account: root
  log: /var/log/report.log
```

- Start a name with a lowercase letter. Use at most 48 lowercase letters,
  digits or hyphens. Use an absolute executable and literal arguments.
  Keep secrets out of both. The command must already be available.
- Set times in the Node's local clock. Use one or more distinct quoted
  24-hour times and optional weekdays (`sun` through `sat`), or an
  `everyMinutes` value that divides 60. The interval starts on the hour.
- Default to the managed account and `availability: session`. Use
  `unattended` for a job that needs to survive logout. A named account,
  including root, needs `unattended` and an absolute log path. Use an
  existing log directory writable by that account. Both streams stay local.
- A missed time is reported and skipped by default. `catchUp: true` runs
  only the latest missed time when the Node returns. Overlaps always skip.
- Preview named accounts with `handspike plan --sudo --approve-jobs`.
  Have the operator review the exact command and supply the resulting
  digest to `handspike apply --approve-jobs --digest <digest> --sudo-stdin --yes`.
  Supply sudo input privately through the CLI. Never put a password in a
  recipe or MCP request. A system schedule for the managed account needs
  sudo without the additional job approval. On a Node with full passwordless
  sudo, leave out `--sudo` and `--sudo-stdin`. A named account still needs
  `--approve-jobs` and the digest.
- Withdrawal plans removal. Review and apply it even if a previous apply
  left the Node behind. The old job may still run until verified removed.
  On the Hub use `handspike-hub node jobs node-a` for the latest status and
  `handspike-hub node activity node-a` for history.
- To schedule a command that a recipe installs, declare the job in that
  recipe and pass the command through a reference whose exposed value
  requires the executable and its package. The job waits only through that
  reference. See
  [Schedule a job from a recipe](recipes.md#schedule-a-job-from-a-recipe).
