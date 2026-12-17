---
type: adr
title: "ADR-0056 - Verify recovery after a network change"
description: "The Hub checks a new Agent connection and any managed SSH route before continuing. Failed checks leave both sides on hold until fresh verification and approval."
status: proposed
created: 2026-12-17
modified: 2026-12-17
---

# ADR-0056 - Verify recovery after a network change

## Context

The operator prepares initial connectivity. Pairing works over any network that carries the encrypted Agent connection. A fleet can then maintain a VPN, firewall or other arrangement. A connection that survived a change may hide a rule that prevents the next login. A failed change can also cut off the very message that would tell the Agent to stop.

## Decision

### Identify the barrier

The recipe marks a custom script, a package manager setup step or a package item with `changesNetwork: true`. A built-in adapter that knows it changes connectivity reports that fact through its formula for the operation. Either makes the change an attended barrier under [ADR-0031](0031-the-hub-plans-and-pushes-runs-of-operations.md). An explicit false cannot override adapter knowledge. The package formula treats [selected apt and Homebrew VPN and firewall names](../packages.md#declare-packages) as network changes. This conservative rule applies even where the package is idle. The Agent also checks the list before upgrading under an older policy. A fleet marks additional effects such as a custom installation hook. A network change and `autoUpdate: true` conflict on the same item. Withdrawing previously delegated work still requires delivery of the new policy.

Show the checks in the plan and bind them to approval, including for held operations. An approved access route requires the Hub operator's local `--identity-file FILE`. The local plan request states only whether the operator will supply the file. With no identity, hold the network step and its dependents before push. Show the Hub command needed to release that work. Independent operations can proceed. A remote caller cannot supply a path. A report cannot start the barrier. A probe that finds the desired state already holds needs no connection check. A withdrawal that merely forgets a check changes no network.

### Before changing anything

The Agent follows the usual working gate of [ADR-0044](0044-the-hub-pushes-a-run-in-one-call-and-the-agent-logs-each-status.md). When the probe requires a write, it reports a `network` run entry naming the operation and phase `changing`. Before sending the entry the Agent durably records its own hold outside the state-shift log. Startup restores a hold from an unfinished change entry if interrupted between those writes. A log replacement leaves the hold in place. The Hub records a hold against that Node, run and operation in the transaction that records the entry. The Agent waits for acknowledgement before attempting the write. If the acknowledgement is lost or the Agent restarts before receiving it, neither side resumes unattended work. Replaying an interrupted change leaves both sides held even if the change never ran.

### Prove recovery

After local verification, the Agent reports the `checking` phase and waits up to 60 seconds. The Hub closes any current Agent connection and waits up to 20 seconds for a new authenticated one to open for calls under [ADR-0054](0054-the-hub-calls-an-agent-only-over-the-agent-connection.md). It requires a successful `network` call and answer on that connection for this Node, run and operation. The Agent answers the in-run check only while waiting at this barrier. Every call has the usual version and credential checks. A private network changes none of the TLS or pairing requirements. A new address grants no identity.

When the Hub manages SSH, it also requires a new login to the pinned machine. The approved access route takes precedence. The Hub operator supplies its administrator identity file to `node apply --identity-file FILE` locally. The serving Hub holds the path in memory for that run only. An adoption route alone uses the Hub's existing key and recorded login account, including a user-only account. Preserve the host keys and verify the pairing. Restore the approved SSH route before recovery. A different route, administrator or pin requires separate management outside this procedure. No SSH check authorizes reinstall, sends credentials to the Node or changes accounts. Without either route, only the Agent check applies.

Only after all required checks pass does the Hub permit that waiting operation to complete. The next operation waits for the usual working gate. If the change fails, either check fails, the wait expires or an interruption leaves recovery unproved, the run stops. The Agent reports failure and skips remaining work when it can. The Hub keeps its hold while the result is unknown and after a failure. Only its own successful checks followed by a completed operation release the in-run barrier. A delayed or replayed report cannot authorize more work.

### After a failure

Both holds survive restart. Reports, observation and recovery checks continue. The Hub starts no later run, retry, access change, adoption or automatic version update on the held Node. Installed schedules continue under [ADR-0055](0055-scheduled-jobs-and-occurrences.md). The Agent suspends delegated package upgrades even when disconnected. An ordinary outage outside a barrier keeps the existing offline policy.

When the Hub changes version, only the update call can reach an Agent at a different version. A report outside the version window is refused. To recover, an operator may explicitly run `handspike-hub node update NODE` for a version mismatch. Use step 1 alone, with the usual checked builds and bounds. Never reinstall over SSH. Both holds survive the update and restart. A held Agent refuses a downgrade because it cannot establish support for the hold in an older build. If the call cannot align versions, restore a matching Hub or install a compatible Agent by hand while preserving the state folder. Verify and approve again before resuming work.

Repair or revert the change outside Handspike and correct the recipe as needed. After the run ends, the Hub operator runs `node verify-network NODE` with `--identity-file FILE` for an access route. Repeat the fresh connection and SSH checks. The post-run `network` call with action `recover` asks the idle Agent for a fresh capture and waits up to 120 seconds for it to finish and the Hub to acknowledge the report. A timeout leaves the Node held. Verification alone releases nothing. A new proof applies only to that hold and live connection. A restart or replacement of that connection requires verification again.

The Hub operator can release with `handspike-hub node apply NODE`. The Node's CLI can release with `handspike apply` under its existing apply grant. Releasing a hold, even with no operations, and sending a network barrier each require `--digest` from a reviewed plan. Neither `--yes` nor MCP `yes` supplies that digest. A supporting client explicitly opts in with `approveNetwork: true` and sends that digest. A client that ignores the new fields cannot authorize either action.

Review the current plan, including a plan with no operations. Explicitly approve its digest, which includes the recovery proof and the ordinary state and execution choices of [ADR-0046](0046-a-cli-request-acts-on-its-own-node-and-apply-pushes-the-plan-it-showed.md). The Hub rechecks the proof and plan under the push lock and requires the Agent to acknowledge release. Only then can a new run start. Neither the old approval nor the one-run sudo password of [ADR-0050](0050-authorize-sudo-for-one-apply-run.md) carries forward.

## Changes to earlier decisions

- [ADR-0047](0047-the-core-owns-primitives-lanes-and-composition-never-policy.md), package selection. The fleet chooses the packages. For the named VPN and firewall packages, the requirement to verify connectivity takes precedence over unattended upgrade policy.
- [ADR-0046](0046-a-cli-request-acts-on-its-own-node-and-apply-pushes-the-plan-it-showed.md), plan digest, apply and confirmation. The digest also covers network checks, the choice to supply a local identity and the recovery proof. The optional digest and automatic confirmation rules no longer apply to network barriers or release. An empty plan still requires an acknowledged release under the push lock.
- [ADR-0054](0054-the-hub-calls-an-agent-only-over-the-agent-connection.md), call table and local socket. Add the `network` call below and the local `node verify-network` command. An Agent held for network recovery refuses a new run with 409 `network_held`. A mismatched version still receives only an update call.
- [ADR-0040](0040-the-hub-brings-every-agent-and-cli-to-its-version.md), version changes and local state. A network hold suspends automatic steps and survives the end of a run, replacement of the log or an update. Only the explicit version repair above can run. Verification and approval still precede any retry.
- [ADR-0044](0044-the-hub-pushes-a-run-in-one-call-and-the-agent-logs-each-status.md), barriers. A pushed run can now contain a Hub-verified barrier. The two network phases are events on the run, separate from operation statuses.
- [ADR-0031](0031-the-hub-plans-and-pushes-runs-of-operations.md), catch-up and delegated upgrades. Neither resumes during a hold. [ADR-0033](0033-the-hub-makes-a-machine-a-node-over-ssh.md) requires a fresh SSH login only where the Hub manages SSH.

Each `network` call names its action, run and operation. The answer is 200 with the Node, action, run and operation on success, 409 `network_held` when the Agent cannot accept that action, or the usual malformed or version refusal. A timeout closes that connection. A new connection cannot answer a prior call.

| Action | Additional body and purpose | Hub wait |
| --- | --- | --- |
| `check` | Check the waiting barrier | 5 seconds |
| `continue`, `fail-agent`, `fail-ssh` | Deliver the outcome to the waiting barrier after the checks, allowing up to 25 seconds for SSH | 5 seconds |
| `recover` | A fresh proof identity for the idle Agent to bind to its capture | 120 seconds |
| `release` | The proof, log identity and sequence of the newly approved plan | 5 seconds |

## Consequences

The operator needs an independent way to repair a bad rule. The Hub cannot perform the repair over the failed path. An inconclusive change can require recovery even if it left connectivity intact. No tailnet, inbound Agent listener or additional SSH account is required.
