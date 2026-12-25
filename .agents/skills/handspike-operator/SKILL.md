---
name: handspike-operator
description: Bring a machine under Handspike management, approve or replace a pairing, manage additional server accounts and SSH device keys, apply an existing recipe, or recover a Node that stopped reporting.
---

# Operate a Handspike Node

Use disposable VMs only while Handspike is in early development. For a Node
that worked before, start at [Recover access](#recover-access). A dropped
connection is no reason to replace a pairing.

## Prepare the two ends

- **On the Hub**, identify the serving account, database, HTTPS origin and
  Fleet checkout. Run Hub commands there as that account. If the service
  uses a custom database, pass the same `--database` path to every Hub
  command. Set `checkout` to the folder containing `fleet/hosts` that
  `handspike-hub serve --fleet` uses. Pairing needs no recipe. Even
  without a declaration, `node list` needs a checkout.
- **On the machine**, use the operator's provisioning and access tools.
  Choose the account that will own the files and run the Agent. It needs
  persistent private storage and an outbound route to the Hub. The Agent
  opens the connection. No inbound Agent port, SSH login from the Hub or
  particular VPN is required. Use HTTPS even on a private network. The
  Hub's serving certificate must name the host in the origin.
- Obtain trusted builds for the machine's OS and architecture at the Hub's
  version. As the managed account, place the Agent and CLI side by side.
  For example, in a directory holding the two new builds on a fresh machine:

  ```sh
  mkdir -p "$HOME/.local/bin"
  install -m 755 handspike-agent handspike "$HOME/.local/bin/"
  export PATH="$HOME/.local/bin:$PATH"
  handspike-agent --version
  handspike --version
  ```

Confirm the intended Node name and the operator's authority to pair it.
Use the same managed account, home and Agent state folder throughout.
On later logins, ensure `$HOME/.local/bin` is on `PATH`.
Stop an existing service with `handspike-agent service stop` before pairing.
Never run `pair` as root.

## Pair once

The operator decides who approves and how to carry the code. **The pairing
code is secret while pending**, for up to 15 minutes. Use a trusted private
path from the intended machine to the intended Hub. Keep the code out of
instructions, chat, logs and transcripts. Arrange that path before running
either form of `pair`. See [an optional private handoff](#optional-private-handoff).

1. On the machine, substitute the actual origin and Node name. Leave this
   command waiting in a private terminal.

   ```sh
   handspike-agent pair --hub https://hub.example.com:7420 --node node-a
   ```

2. On the Hub, run `handspike-hub node requests`. Check the name, time,
   expiry and existing pairing. The list has no codes. The code from the
   installed Agent selects the exact request, even among several for one
   name. Stop on a mismatch. Refuse a known unwanted request with
   `handspike-hub node refuse NUMBER` after checking its number.

3. On the Hub, run `handspike-hub node approve node-a --code "$code"`
   with the privately supplied value. Keep shell tracing off. The code
   is a process argument, so use a context where arguments are private.
   A refusal can leave it live. If the Hub says the Node is paired, stop
   and check [replacement](#replace-a-pairing).

4. Wait for the Agent's `pair` to finish. If interrupted, repeat the same
   command to resume. It can finish an approval already given. If the
   request expired or was refused, verify the reason before starting a
   fresh request. If proof verification fails, stop and verify both ends
   and the route.

### Optional private handoff

For example, an authorized runner with trusted sessions to both ends can
run the same `pair` command with `--no-wait` and capture stdout in memory.
Stop on failure or an unexpected JSON `node`, `hub_origin` or `state`.
For `pending`, check the request on the Hub as above. Pass the JSON `code`
directly to the approval process as the value of `--code`. After approval,
repeat the same `pair --no-wait` command on the machine. If the first call
returned `paired`, skip approval.

Require `paired` before starting the Agent. Return only the outcome and
Node name to the Orchestrator. Suppress raw output and argument logging
on failure too. This example needs no shared file.

## Verify readiness

Start the Agent once. Choose the path that fits the machine.

- For a supervised test, run `handspike-agent serve` in a separate terminal
  and keep it running.
- For a new user service, run `handspike-agent service install` as the
  managed account. For an existing stopped service, run
  `handspike-agent service start`. Check `handspike-agent service status`.
  On Linux, heed any warning about lingering after logout. On macOS a
  login agent needs a desktop session. An SSH login alone does not start it.

On the Hub, run `handspike-hub node list --fleet "$checkout"`. Check this
Node’s row. Read `pendingRequest` separately from `state`. An existing
pairing can still work while another request is pending.

| State | Next check |
| --- | --- |
| `unpaired` or `pending` | Verify the intended Hub and request. Neither state grants access. |
| `paired` | Approval succeeded. Check that pairing finished and the Agent started. Wait for its first report. |
| `reported` | The Hub received a report. Check the Agent connection before sending work. |
| `ready` | The Agent reported under this pairing and answered the connection probe. Check the report time and whether the Node is behind. |
| `revoked` or `pair-again` | Establish why trust ended before pairing again. |

Read `update` too. It is `null` when no update is under way or left over. It
can also be `null` while an update waits for a run to end.
`offline` means the Hub retries by itself. `operator` means the Node needs
you: follow [Recover an Agent after an update](#recover-an-agent-after-an-update).

Confirm a live round trip with `handspike-hub node inventory node-a --refresh`
on the Hub. On the machine, run `handspike state` to confirm the CLI reaches
the intended Hub and the report covers this Node. Inventory and recipe
captures are separate. Resolve failed captures before relying on them.

## Apply an existing recipe

Check that the serving Hub has the intended Fleet revision and the machine
meets the recipe's prerequisites. For example, a standard Mac account needs
working, writable Homebrew before routine package changes.

On the Node, run `handspike plan`. Review the operations, held work and
changes the Hub cannot apply. A changed package selection can need another
report. Wait for a current capture and plan again. With the Node's `apply`
grant and approval for this plan, run `handspike apply` interactively or
`handspike apply --yes --digest "$digest"` with the reviewed digest. If the
plan changes, review it again.

From the Hub, use `handspike-hub node plan node-a --fleet "$checkout"`
and `handspike-hub node apply node-a`. The serving Hub plans the apply from
its own checkout and must be running. A push to an absent Node can mark it
behind for later work.

Review the complete `packages.updates:policy` replacement before approving
automatic upgrades. Confirm its completion separately from package changes.
If the Node was unreachable, review and apply the policy again when it
returns. Until then the old permission remains active. For fresh package
availability, request `handspike-hub node inventory node-a --refresh`, then
read `handspike state`. Check `handspike-hub node activity node-a` for
independent upgrades and holds after reconnection. Its `planned` entries name
each change a pushed run was to carry out, a catch-up's included. The entries
that follow for the same run and subject give each outcome, `skipped` when the
push never reached the Agent
([Read what a run changed](../../../docs/activity.md#read-what-a-run-changed)).

Check the run ID with `handspike state --run "$run"` on the Node. Verify
the expected operations completed and inspect the actual result. Check
`handspike state` and plan again after the report. A clean result has no
outstanding changes, held work or failed operations and the Node is current.

## Manage optional server access

Use only an explicitly selected server access recipe and operator-provided
SSH. Ordinary pairing and Agent applies leave this work alone. Keep the
operator's own recovery route open. If SSH is unavailable, leave account
preparation and recovery to the operator.

1. Confirm the Node pairing and managed account. Independently verify
   the address and host public keys. Check that the server accepts
   `~/.ssh/authorized_keys` and that local policy permits the account.
   On Debian check public-key login for a password-locked account. On
   macOS check Remote Login and its access group. For existing accounts
   the operator must supply a safe home and any required membership.
2. Use a separate non-root administrator, the Hub's matching builds
   folder and a non-interactive SSH identity generated on the Hub.
   Verify a fresh key-only login and uncached sudo to root and the
   managed and additional accounts. Do not change the Agent's sudo
   rules. Use a different key pair on every connecting device. Put
   only the public halves in the recipe. Keep all private keys on
   their originating machines.
3. Run `handspike-hub node access --recipe "$recipe" --identity-file "$identity"`
   on the Hub. Use the same database and builds paths as the serving
   Hub. This probes real SSH and sudo and checks the current pairing.
   Review the proposed route pin, host and administrator fingerprints,
   account, additions, removals and warnings on each Node. The Hub
   may install its checked helper during planning. A missing account
   holds the keys until prepared or explicitly declared with
   `"create": true`. Review the new plan before creation.
4. To withdraw a device, declare its public key with `"revoke": true`
   across the selected servers. Omitting a key keeps it in additive
   mode. Exact mode removes unlisted keys. Never use `node revoke`
   to withdraw one SSH key.
5. Repeat the command with `--approve "$digest"` for each approved
   Node. A last-key warning requires explicit approval to add
   `--approve-last-key` and a successful independent administrator
   recovery check. Review changed plans again. The Hub verifies a
   fresh administrator login and sudo after each change.
6. Check every result, including each `revoked` list. Confirm fresh
   logins from the retained devices and refusal from the withdrawn
   device, each using only its own key. An unconfirmed change may
   already have taken effect. Inspect the actual account from the
   recovery route and plan again. A clean repeat has no changes.

See [Additional accounts and SSH device keys](../../../docs/server-access.md)
for recipe examples and platform differences.

## Verify a network change

The Hub treats selected apt and Homebrew VPN and firewall packages as
network changes by name. See the list in `docs/packages.md` in the
Handspike checkout. Remove automatic upgrade requests for those packages.
For an attended network change, arrange an independent repair route.
Review the plan and supply `--digest "$digest"` explicitly. For an approved
administrator route, plan and apply on the Hub with
`--identity-file "$identity"` on each command. Never send the key or path
from a Node. Adoption alone uses the Hub's own key. Without managed SSH
the fresh Agent connection and Hub call suffice.

If a network change fails, inspect `handspike-hub node activity node-a`
for `network:recovery`. `node list` and `handspike state` show the same hold
as `networkHold`, also for a Node that is not behind. After a Hub restore or
a new pairing, the hold can name a run that the Hub does not have. Recover it
the same way. If `verify-network` says that the managed account is missing, an
adoption did not finish: run `handspike-hub node adopt` for the Node again. That
leaves the hold in place, so then verify again. Scheduled jobs continue. Automatic upgrades,
retries and later work wait. Repair or revert through the independent route
and correct the recipe. Restore any pinned SSH route. Keep the pairing
and state. For a version mismatch only, the Hub operator can request
`handspike-hub node update node-a` over the Agent connection.

After the failed run ends, run `handspike-hub node verify-network node-a`,
adding the administrator identity option where applicable. Review a new
plan, including held work. Even for an empty plan, release only with its
explicitly approved digest through Hub apply or the Node CLI with the
apply grant. Supply new one-run authorization when needed. Reconnection
alone never clears this hold. See [network recovery](../../../docs/network-recovery.md).

## Recover access

For a network hold, follow [Verify a network change](#verify-a-network-change)
above. When `node list` shows `update.state` as `operator`, follow
[Recover an Agent after an update](#recover-an-agent-after-an-update). For an
ordinary outage, use the steps below.

1. Record the last report time, state, behind flag and relevant run ID.
   Check the Hub service, the route from the machine, the origin and
   certificate name, and the Agent service and login session. Repair
   access with the operator's tools. Keep the existing state and pairing.
2. After a route loss or restart, let the Agent reconnect. Repeat the
   readiness checks. An apply that could not reach the Node can return
   `not-pushed`. When the Node reports, the serving Hub plans what is still
   owed from current state. Allow for another check-in and fresh captures.
3. If a reply was lost, look up the original run and inspect its effects.
   Stopping the CLI stops following the run. The work can continue.
   Report an unknown outcome as unknown. After one in a script, a package
   or a job, the Hub starts no catch-up for the Node: check that nothing of
   it still runs, then apply again, even when the plan is empty. A cut-off file, link, setting or step
   move is finished at a later report. The Agent's scheduled upgrades and
   installed jobs go on. An upgrade whose own outcome is unknown is held
   until you apply, and does not hold catch-up. Never repeat an action just
   because its acknowledgment was lost. Review remaining work separately.
4. If still stuck, report the failing stage, last confirmed result and
   next check. If verification fails, check the Hub's certificate and
   trust anchor. Never disable TLS or reset the store to fix connectivity.

### Recover an Agent after an update

The Hub updates each Agent to its own version. An Agent that accepted an
update and has not reported since shows `update.state` as `operator`, and the
Hub's log has a warning. The machine may be asleep, or the new build may not
start. The Hub cannot tell which.

1. Read `update.detail` in `node list`. If it names another failure, such as a
   refused call or a missing build, correct that, then go to step 5.
2. Check whether the machine is on, awake and has a route to the Hub. If it was
   away, bring it back and wait for a report. The Hub then clears the state by
   itself. A macOS login agent also needs a desktop session.
3. If the machine is up, run `handspike-agent service status --check` as the
   managed account. If it says the service is not loaded or is inactive, start
   the service and check again. If the command itself does not run, or the
   service exits or keeps stopping, even when one check passes, the build does
   not work. Through the console or the operator's own SSH access, as the
   managed account, put a working build in place and restart the service. Get
   approval first if you do not hold it.

   ```sh
   ./handspike-agent --version
   install -m 755 handspike-agent "$HOME/.local/bin/handspike-agent"
   "$HOME/.local/bin/handspike-agent" service restart
   ```

   A LaunchDaemon needs root for the restart. Keep the Agent's state folder
   and pairing. Never pair again to fix a build.
4. Wait for `ready` in `node list`. An older working version keeps the
   `operator` state, so that the Hub does not send the failed build again. A Hub
   upgraded since the Agent accepted the update sends its own version instead.
5. Once the Hub has a build that starts, run `handspike-hub node update node-a`
   and check that `update` is `null`. The command refuses while the Agent works
   on a run. Wait for the run to end.

See [Check an update and recover an Agent](../../../docs/agent-updates.md).

### Replace a pairing

For a verified rebuild using the same Node name, start a fresh request on
the rebuilt machine. The old pairing keeps working. Only when authorized to
end that pairing, approve the verified request on the Hub with
`handspike-hub node approve node-a --code "$code" --replace`. This ends the
old credentials and the work they authorized. Read what the command says it
set aside. The Hub then sends the Node nothing until an operator applies, so
finish pairing, verify readiness, recover any network hold that `node list`
shows, and plan the Node.

A rollback of a procedure that worked on the Node before, or a run that
continues a stopped attempt of it, asks for
`--machine node-a=same` or `--machine node-a=new`. Never guess. Use `same` only
for the machine that did the work, with its files in place, and `new` for a
rebuild. See [When a Node was paired again since](../../../docs/procedures.md#when-a-node-was-paired-again-since).

To withdraw trust, an authorized operator can run
`handspike-hub node revoke node-a`. For a revoked Node or a confirmed Hub
store reset (`pair-again`), verify the intended peers and obtain approval
to pair again. Neither case needs `--replace`. A store reset alone does not
end the old Agent and CLI credentials on the Hub. Revoke the Node when they may
have leaked.

Revocation does not reach the machine. Its Agent goes on with automatic package
upgrades, and its installed jobs go on running. To retire a machine, withdraw
both and apply before you revoke it. Otherwise remove the Agent's service there with
`handspike-agent service uninstall`, and stop its jobs by hand. `service stop`
lasts only until the next boot or login. See
[Revoke a Node](../../../docs/pairing.md#revoke-a-node) for both.
