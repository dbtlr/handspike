# Change a Node's network and verify recovery

Prepare the initial route and [pair the Agent](pairing.md) first. The Agent
opens an outbound encrypted connection. A VPN or private network still needs
HTTPS, the Hub's trust anchor and the current pairing. No particular network
provider or inbound Agent port is required. Changing the path or a Node's
address gives it no new identity.

## Mark the change

Mark each script whose apply or down can change connectivity. For example,
a fleet with its own route management tool might use this in
`layers/host-node-a/scripts.yaml`.

```yaml
private-route:
  changesNetwork: true
  check: /usr/local/bin/example-route check
  apply: /usr/local/bin/example-route enable
  down: /usr/local/bin/example-route disable
```

The example tool's check must follow the [script exit codes](fleet-configuration.md#run-script-steps)
and make no changes. A narrower replacement must repeat the marker.
Keep accounts, keys, sudo policy and SSH service configuration out of Agent
scripts.

In `packages.yaml`, the same marker works on an item or a custom setup
step. Use it when the local installation, upgrade or removal changes the
route. For example, a package with a site-specific activation hook could use
the following declaration.

```yaml
items:
  - {manager: apt, name: example-route, version: latest, changesNetwork: true}
```

A [procedure's](procedures.md) step takes the same marker, and a package or
step that a procedure's stage lists keeps its own. The digest of the
procedure's plan is then the approval, and the checks below follow the change. A
failed one stops the procedure and leaves the hold. The marker covers the
step's down too: the digest that approves a [rollback](procedures.md#roll-back)
approves it, the checks follow it, and a failed one stops the rollback.

The Hub automatically marks [selected VPN and firewall packages](packages.md#declare-packages)
by name, even if the recipe sets `changesNetwork: false`. Mark any additional
network effects you know about. A marked or automatically recognized item
cannot also declare `autoUpdate: true` because every change needs an
attended apply. Confirm that older Agents receive the new policy before
relying on it.

## Review and apply

Arrange an independent way to get back in first. Check that the serving
Hub uses the intended Fleet checkout. The plan names the required checks
and shows the operations waiting for the operator. Review the plan before
passing its digest as `$digest`. With the Node's `apply` grant, use the
Node's own CLI.

```sh
handspike plan
handspike apply --digest "$digest"
```

Alternatively, use the Hub. For an approved [administrator access route](server-access.md),
supply the private key file on the Hub for each invocation below. Omit
`--identity-file "$identity"` for adoption alone or a Node without managed SSH.

```sh
handspike-hub node plan node-a --fleet "$checkout" --identity-file "$identity"
handspike-hub node apply node-a --digest "$digest" --identity-file "$identity"
```

The Hub retains no operator identity file or path after the run. The Node's
CLI and MCP cannot provide one. Without it, work requiring the administrator
login and its dependents stay held. An adopted Node uses the Hub's existing
login, including a user-only login. If both routes exist, use the approved
administrator identity. These checks grant no new reinstall authority.

If the plan also needs sudo, preview with `--sudo` and use
[one-run authorization](fleet-configuration.md#authorize-one-apply)
with the reviewed digest. Preserve any required job approval too. Neither
`--yes` nor MCP confirmation supplies a reviewed digest. A plan change means
reviewing a new digest.

A check that already holds needs no reconnect. Before an actual change the
Hub and Agent record a hold. After the local check passes, the Agent waits
up to 60 seconds for the Hub. The Hub requires a **new** authenticated
Agent connection and a successful call over it. With managed SSH, the Hub
also requires a fresh login to the pinned machine and proof of its pairing.
Only then can the next operation start.

## Recover a failed check

A failed or interrupted change may have taken effect. Stop following an
unreachable run if necessary. Read `handspike-hub node activity node-a` and
the next plan. The `network:recovery` hold survives restart. A Node can be
Ready and still held. Reports and installed jobs continue. Automatic package
upgrades pause even offline. An ordinary outage without a network hold
leaves delegated upgrades enabled.

1. Use the independent route to repair or revert the change. Correct the
   recipe too, or the next plan may propose the same change. Restore the
   original SSH route, account and pins when managed. The Hub cannot
   replace those pins during recovery. Keep the Agent's state and pairing.
2. If the versions differ, run `handspike-hub node update node-a` on the Hub.
   Only the update call is available across versions. Automatic updates
   and SSH reinstall stay paused. A downgrade is refused during the hold.
   If necessary, restore a matching Hub or
   [install a compatible Agent by hand](agent-updates.md#put-a-working-agent-back-by-hand),
   keeping the state folder.
3. After the Agent reports the interrupted run's end, run
   `handspike-hub node verify-network node-a`. Add
   `--identity-file "$identity"` for an administrator access route.
   This repeats the connection checks and waits up to 120 seconds for a
   fresh capture and report. Failure leaves the hold in place.
4. **Plan again and approve the new digest**, even if the plan is empty.
   Use either apply path above. Review held operations as well as the
   proposed changes. A new network change requiring a local SSH identity
   still waits for the Hub operator. Never reuse the old approval or sudo
   authorization. If the verified connection closes, verify again.
5. Check the activity for a cleared hold and plan again. Confirm the
   intended changes completed and that no work remains held.

If an answer is lost, inspect the recorded outcome before trying again.
The Hub keeps an unacknowledged release on hold. Repeat verification and
review when the hold remains.
