# Run a user service and recover missed work on Debian

The [server pilot test](../packages/test-rig/src/server-pilot.rig.test.ts)
runs one [Fleet configuration](../packages/test-rig/fixtures/server-pilot)
on a disposable Debian Node. It uses the shipped Hub, Agent and CLI.
[Run the file alone on a fresh guest](../packages/test-rig/README.md#run-the-debian-server-pilot).
The test prints its evidence on lines beginning with `[server pilot]`.
The steps below explain what it does and how to diagnose a failure.

## Prepare the account and route

The operator provides a regular account, a writable home, the Agent and
CLI binaries and a route to the serving Hub. The rig administrator creates
`hspilot` without sudo membership and runs `loginctl enable-linger hspilot`.
Lingering keeps the systemd user manager running after the last logout.
As the managed account, check that `loginctl show-user hspilot -p Linger --value`
prints `yes` and `systemctl --user show --property=Version` succeeds.
The [backup](../packages/test-rig/fixtures/server-pilot/layers/base/jobs.yaml)
uses the default user timer. It depends on that manager. Selecting
`availability: unattended` would request a system timer and require
[separate authorization](scheduled-jobs.md#choose-the-account-and-approve-changes).

Use a fresh home with no mise installation, a named time zone, the usual
Debian tools including Bash, Perl, curl and tar, and access to the mise
and Node.js downloads. The rig writes sample data to `~/pilot/sample`.
Ports 18080 and 18081 on guest loopback must be free.

The test starts a scratch Hub with `serve --fleet`. The stopped Agent
[requests pairing](pairing.md#pair-without-waiting) through a TCP relay.
Check that `node list` shows the pending request before approving the
one-time code on the Hub. Finish pairing and start the Agent as a user
service. Wait for `ready`. The Agent opens the encrypted connection.
The rig uses SSH to prepare and inspect the guest. The Hub has no SSH
route, and the recipe requires no particular VPN. Test elevated
permissions [separately](../packages/test-rig/README.md#verify-standing-sudo-permissions-and-one-run-approval).

## Read the plan and check the result

For each revision, inspect the plan on the Hub. The serving Hub uses the
same checkout for apply. In these commands `checkout` is the scratch
Fleet configuration. Supply the same `--database` as the serving Hub.

```sh
handspike-hub node plan node-a --fleet checkout
handspike-hub node apply node-a --yes
handspike-hub node jobs node-a
handspike-hub node activity node-a
```

1. Start with the base scope. Wait for current inventory, package and
   scheduler observations. Check that the plan puts mise setup before
   Node.js, writes the service files and schedules the backup. Nothing
   should be held or need sudo. After apply, compare the mise row in
   `handspike state` on the guest with
   `~/.local/bin/mise exec -- node --version`. Both should identify 24.11.1.
2. Add `tags: [web]` in `fleet/hosts/node-a.yaml`. The
   [service step](../packages/test-rig/fixtures/server-pilot/layers/tag-web/scripts.yaml)
   needs inventory answers for systemctl and curl. Wait for the Agent
   to receive the new checks and report. Apply and read
   `http://127.0.0.1:18080` on the guest. Expect `v1`. The process reads
   the release once at startup. The test checks its PID, account, cgroup
   and executable against the running unit and mise.
3. Let the timer archive the sample. Extract `sample` from
   `~/pilot/backup.tar` into a separate directory and compare the bytes
   with `cmp`. The test never invokes the backup command itself on the
   guest. Repeat apply. Expect `nothing-to-do`, the same service PID,
   start count, backup installation and timer invocation, and zero
   registrations.
4. Add the `monitor` tag alongside `web`. The
   [registration step](../packages/test-rig/fixtures/server-pilot/layers/tag-monitor/scripts.yaml)
   takes the endpoint from a fresh service check. The guest-local
   [stand-in](../packages/test-rig/fixtures/monitor.mjs) records every
   POST to `/services/pilot`, including duplicates. The rig stops it
   between plan and apply. The run must report `scripts.step:register`
   failing its check with exit 40 and leave the record empty. Restore
   the registry and wait for catch-up. Expect one entry for the live
   endpoint, still one after repeat apply. Registration is explicit.
   This pilot defines no automatic triggers, alerting or maintenance windows.

## Prove both interruptions

Change `release` in `layers/base/variables.yaml` for each update. It
supplies both the version file and the expected HTTP response.

- **Before delivery**, the rig cuts the relay and waits for `reported`
  in place of `ready`. The Hub plans v2 from its last observations.
  Apply exits 75 with `not-pushed`, leaving the Node behind as
  `unreached`. Change the sample while disconnected. Restore and compare
  the new backup while v1 still responds. Reopen the relay. Without
  another apply, check that the same offline occurrence reaches the
  activity audit log, one accepted catch-up run serves v2 and the Node is
  current. Reports can reach the Hub before the Agent connection is ready.
  Any earlier push attempts must show a refused run with all work skipped.
- **After restart**, a temporary systemd drop-in delays the return from
  `restart` for at most 75 seconds. Once v3 answers and the third start
  is visible, the rig cuts the relay and releases the delay. The Agent
  verifies v3 and logs completion. On the Hub, that same run still shows
  `web` working and `register` pending. Reopen the relay. Expect that run
  to finish, the same v3 PID, three starts total in `~/pilot/starts`
  and one registration. The next plan must be empty and the Node current.

Only the rig controls the relay and the delay. Neither interruption is
a declared network change. A failed [network verification](network-recovery.md)
still holds a Node until verification and fresh approval.

## Diagnose a discrepancy

Read the operation and phase in `handspike state --run <run>`. Inspect the
managed account on the guest. Handspike reports script exit codes and
keeps program output local.

| Step and exit | What to check |
| --- | --- |
| web check 20–22 | Check curl and systemctl, compare the version file with the declared release and verify the user manager is reachable. |
| web check 23–24 | Read the live endpoint and check that the account can write its check outputs. |
| web apply 30–33 | Inspect `systemctl --user status pilot.service` and `journalctl --user -u pilot.service`. Check the mise runtime and loopback port before retrying. |
| register check 40 | Restore the stand-in on port 18081 and check its service URL. A failed read gives no evidence of absence. |
| register check 41 | Inspect the conflicting endpoint or duplicate entries. The step leaves them alone. |
| register apply 42 | Check the registry and read its entries before retrying a failed write. |

## Machinery gaps

The planner orders script steps before package items. A script can
depend on another script's output, but cannot require a package operation.
The operator therefore stages this recipe in two applies, confirming
Node.js before selecting `web`. The fleet also supplies the systemd
enable, restart and readiness checks as Bash. There is no service lane
to connect that lifecycle to a package or file change. The outage
controls and independent start count are test instrumentation.
