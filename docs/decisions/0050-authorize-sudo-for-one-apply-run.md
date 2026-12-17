---
type: adr
title: "ADR-0050 - An operator authorizes sudo for one apply run"
description: "A recipe declares how a step runs. A program can also reveal a need for sudo. The Hub holds that work until an operator supplies authorization for one run, and keeps only the outcome."
status: proposed
created: 2026-12-13
modified: 2026-12-17
---

# ADR-0050 - An operator authorizes sudo for one apply run

> [ADR-0054](0054-the-hub-calls-an-agent-only-over-the-agent-connection.md) changes the transport: the password reaches the Agent only over the Agent connection, under the trust anchor of [ADR-0051](0051-the-agent-opens-an-encrypted-connection.md).

## Context

A tool can do most of its work as the managed account and ask for sudo for one command. Starting the tool as root can change which files it reads, where it installs things and who owns them. Another recipe may need root for the entire step. Even on the same Node, a later check may need only read access.

The fleet decides how each recipe runs ([ADR-0047](0047-the-core-owns-primitives-lanes-and-composition-never-policy.md)). Handspike needs a way to carry an operator's authorization to the Node without making it available to the next run. Retrying a password request on every check-in risks locking the account.

## Decision

### Choose the account in the recipe

Compose the Node's recipe across scopes under [ADR-0005](0005-tags-are-the-only-grouping.md). Identify the action and its subject explicitly. For a [script step](../fleet-configuration.md#run-script-steps), the step name identifies the subject and its desired state selects apply or down. The selected step in `scripts.yaml` supplies its `elevation` mode as part of the whole declaration. A narrower replacement that omits it gets the default. A lane adapter whose tool cannot change anything without root, such as apt, runs those changes through sudo; that is a fact the adapter reports about its tool. The manager's setting in `packages.yaml` then chooses only when the Hub needs authorization for them, with a default. apt's `apt.elevation` is `sudo`, the default, which declares the need as a `sudo` step does, or `user`, which declares that the Node's sudo rules grant those changes to the managed account without a password, so the need for authorization stays unknown until a change asks for a password ([packages](../packages.md#authorize-apt-changes)). Its checks run as the managed account. Beyond the changes a lane's tool cannot make without root, no formula or lane adapter fixes a list of privileged tools, commands or subjects.

| Mode | Account for the step | When the Hub needs authorization |
|---|---|---|
| `user` (a step's default) | The managed account | After a program reveals a need for sudo |
| `sudo` | The managed account, with individual commands requesting sudo | Before sending the operation |
| `root` | Root for the entire step | Before sending the operation |

The check inherits the step's account. A root step can explicitly run its check as the managed account. This choice applies to the initial probe, verification after apply or down, and later monitoring. A managed-account check leaves the change itself subject to the declared mode. Reject unknown modes and invalid overrides. A change to either choice changes what must be planned and verified.

Keep the check's account with the recorded check under [ADR-0032](0032-operations-are-carried-out-by-formulas.md). A scheduled check has no run authorization. If it lacks permission, report the thing as **unchecked**. Do not substitute another account, infer absence or drift, or prompt. A consumer that cannot obtain a required fresh output also lacks a result. The existing rules for verification, redaction, retirement and dependency order still apply. Forgetting a withdrawn step's check executes no script and needs no elevation.

### Check the managed account’s standing permissions

For the server pilot, the operator alone sets the Agent account’s standing sudo policy on the Node. Pairing neither requires nor changes that policy. The Hub and Agent install no rules for the Agent. SSH access, including accounts, keys, sudo rules and the SSH service, stays outside the Agent’s authority ([ADR-0033](0033-the-hub-makes-a-machine-a-node-over-ssh.md)). A CLI grant controls a request to the Hub independently of local policy.

A script can declare `passwordlessSudo`, a list of absolute commands with explicit, literal argument lists that must already be permitted as root without a password. Use non-secret values only. The declaration is a prerequisite for the operation. It never changes the account, grants permission or runs the command. Dynamic commands can still rely on script-owned checks and discovery.

Use the paired Agent’s current inventory ([ADR-0049](0049-machine-inspection-and-node-inventory.md)) when planning and before pushing. Hold the operation and its dependents when an answer is missing, inconclusive, denied or requires a password. Keep these reasons distinct. Authorization releases none of those holds. Include the exact declarations in operation inputs and therefore in the approval and script digests. Keep ordinary inputs and recorded checks compatible with version 1. An older Agent cannot supply affirmative evidence and its strict input schema rejects the new field.

At apply the Agent repeats the permission check before each script body, including verification. Ask sudo to list the rule as the managed account with cached authorization ignored and prompting disabled. Listing a command successfully does not prove it is passwordless. Require affirmative evidence from the matching rule. Where sudo cannot show that rule directly, accept only an unambiguous literal entry for root. Never infer a permission from a diagnostic or an unrelated rule. Fail a mismatch with the step, declaration number, expected permission, observation and a corrective action. Omit arguments and program output. The script must still handle failures from sudo itself, which enforces local policy on every invocation. See [operator preparation](../fleet-configuration.md#check-existing-passwordless-sudo-permissions).

### Approve the run that will be sent

The operator supplies the password on standard input to one of these commands. How the operator obtains it is outside handspike.

- `handspike apply --sudo-stdin --yes` acts only on the caller's Node and requires its current `apply` grant.
- `handspike-hub node apply node-a --sudo-stdin --yes` uses the Hub operator's existing access to the named Node. The command hands the apply to the serving Hub over its local socket ([ADR-0054](0054-the-hub-calls-an-agent-only-over-the-agent-connection.md)).

Require `--yes` with `--sudo-stdin` so approval never competes with the password for standard input. Reject missing or invalid input without falling back to an ordinary apply. The password grants no new request, choice of Node or command. Ordinary apply keeps its confirmation rules.

For sudo, the plan request indicates only whether the operator intends to supply authorization. Planning neither takes nor tests a password. Show the effective mode and check account, which operations need sudo and why, and the operations selected and held. With authorization, release only holds that it satisfies. A missing formula, unknown inventory fact, unsatisfied prerequisite or other independent restriction still holds the operation.

Bind approval to that choice under [ADR-0046](0046-a-cli-request-acts-on-its-own-node-and-apply-pushes-the-plan-it-showed.md). The digest covers authorization presence, the Node and state, the selected run in order with its inputs and execution choices, and the held operations and reasons. It contains nothing derived from the password. The Hub plans again for the authorization actually supplied and checks the approved digest, including a digest supplied with `--digest`. A different selection or authorization choice requires a fresh plan and approval even with `--yes`. Push nothing on a mismatch. Keep the Node's push lock and state checks. Never add held work to an already approved run.

MCP accepts no password or stdin option. Without approval it returns the ordinary plan. With approval it applies what it can and names any run it pushed for the caller to follow. When sudo is needed, give the next CLI command, `handspike apply --sudo-stdin --yes`. Never ask for a password through MCP.

### Carry authorization once

The password travels only in the apply request to the Hub and the corresponding push to the Agent, or to the Hub's SSH executor for work already assigned there. Keep it separate from operation inputs. Bind it to that Node and run. The CLI sends it only to its configured Hub and the Hub only to the intended executor. Never forward it on a redirect.

Keep the caller, pairing and version checks. The password reaches the Hub over HTTPS and the Agent over the Agent connection, each under the Hub's trust anchor ([ADR-0051](0051-the-agent-opens-an-encrypted-connection.md), [ADR-0054](0054-the-hub-calls-an-agent-only-over-the-agent-connection.md)), or over the serving Hub's local socket from a Hub command. It never travels over plain HTTP. SSH retains its pinned keys and checked builds under [ADR-0045](0045-the-hubs-ssh-executor-runs-the-local-executor-on-the-far-machine.md). Elevation gives no new SSH route, login, adoption privilege or permission to run an account's private executor copy as root. The Agent service stays under the managed account. The access and barrier rules of [ADR-0033](0033-the-hub-makes-a-machine-a-node-over-ssh.md) still apply.

Establish support before sending a password or relying on an elevation choice. If a participant cannot honor it, refuse or hold the affected work visibly. Never retry with unknown fields stripped, reinterpret a root step as a user step, or send the password to an older receiver that may ignore it. Preserve the version window and exact formula checks of [ADR-0040](0040-the-hub-brings-every-agent-and-cli-to-its-version.md). A Node whose work never needs elevation can run without sudo installed or any authorization for sudo.

Keep the password only in memory for as long as each participant needs it. Exclude it from arguments, environment variables, files, databases, Fleet configuration, stored checks, state-shift logs, reports, output, diagnostics and logs, including rejected requests and program failures. Keep even a fingerprint out of plans and records. Release it and end access to it on every exit, including refusal, interruption and restart. Neither the helper nor cached sudo permission from this run may serve another run or a scheduled check. Stopping a follower leaves an accepted run alone.

Preserve the single push and acceptance rules of [ADR-0044](0044-the-hub-pushes-a-run-in-one-call-and-the-agent-logs-each-status.md). A duplicate cannot replace authorization or start another check. A lost answer leads to withdrawal, never another send. Recovery and report replay can reconstruct outcomes only. An offline Node, a later apply and a run started at check-in never inherit the password.

### Check once and report the outcome

Before any operation in a run carrying authorization, the executor validates the supplied password once on the Node through the sudo password helper (`sudo -k -A -v`). A prior cached authorization cannot stand in for this check. A refusal ends the run as **sudo password refused** before any change, including independent work. Report the unstarted operations as skipped. Never retry a refusal. If validation cannot run, stop before changes and report the cause. Successful validation leaves each command subject to the Node's sudo rules.

Make the helper available to programs in the run, including managed-account programs whose need was unknown. After validation, the helper can serve the checked password only to sudo requests from that run. Keep it out of script inputs and outputs. End access when the run ends, including for programs that outlive it. A program asking through the helper without authorization ends its operation as **needs sudo**, even if the program would otherwise report a normal check result. Never restart it as root. This signal covers cooperating programs. A terminal prompt, a program reading its own standard input or a graphical prompt may never reach the helper. A timeout, diagnostic text or generic failure alone proves no need for sudo.

When authorization is missing, distinguish two cases.

- **Known at planning.** Hold each declared or previously discovered need and every direct or indirect dependent. Send the remaining independent work. If everything is held, push nothing.
- **Discovered during execution.** Report the operation's failure with a distinct machine-readable reason. Skip its dependents and continue independent work under [ADR-0031](0031-the-hub-plans-and-pushes-runs-of-operations.md). An existing barrier or attended failure still stops the run. Discovery does not retroactively make the operation a barrier or undo work already done.

The Hub records a discovered need against the Node, formula and subject. A need on one Node or subject has no effect on another. Record it before planning catch-up, including when the outcome arrives by report replay. The next plan shows the need up front. When the Hub knows before the push that an operation needs sudo, whether declared or discovered in an earlier run, it marks the operation attended. If that operation fails in an authorized run, all undecided operations stop under [ADR-0031](0031-the-hub-plans-and-pushes-runs-of-operations.md), including independent ones. The Hub remembers the discovered need across restarts. Neither a later report nor an ordinary apply retries it. Clear the mark only when an authorized run completes that operation successfully. Failure, refusal, interruption, a skip or completion of unrelated work leaves it in place. A recipe's declared requirement remains in force after success.

While this work is owed, the Node stays behind for **needs sudo**. Reports can still advance independent work. Both apply commands give **needs sudo** the same distinct nonzero exit for a hold or a discovery, including after a partial run, and show the corresponding command above for the same Node. The next plan also gives that command. **Sudo password refused** has its own nonzero exit. Keep both outcomes distinct from ordinary holds, failures and request refusals, and visible in structured results and run or state reads as applicable.

**Eligibility grants no elevation.** The same apt authorization covers the index refresh and the exact installation in that run. After the refresh the Agent must check the new preferred candidate against any range. Neither an authorized run nor a passwordless rule releases a version hold or an apt-mark hold. The Agent reads installed versions and local policy as the managed account. No later run inherits the password.

**A prior run cannot authorize independent work.** The Agent uses a fresh discovery helper without a password. Default apt elevation holds an eligible upgrade for an authorized apply. Only an applied `apt.elevation: user` permits trying passwordless apt. The Agent remembers a discovered password requirement across restarts and reports it with package observations. It waits for a successful authorized operation before trying that subject again.

## Consequences

An operator authorizes the selected run, including programs whose need for sudo first appears during that run. The operator must trust the recipe and the programs it invokes. A newly discovered need may follow partial changes. The next authorized apply probes again before changing anything. Handspike can remember why work waits without keeping the means to perform it unattended.

## Changelog

- 2026-12-14: The password travels to the Agent in the run call on the Agent connection, and from a Hub command over the serving Hub's local socket. `node apply` takes no `--fleet` ([ADR-0054](0054-the-hub-calls-an-agent-only-over-the-agent-connection.md)).
- 2026-12-15: A lane adapter runs through sudo the changes its tool cannot make without root, and the manager's setting in `packages.yaml` chooses when the Hub needs authorization for them. apt's `apt.elevation` defaults to `sudo`, a need known at planning.
- 2026-12-15: Keep sudo approval independent of package version eligibility.
- 2026-12-15: Keep one-run authorization out of independent upgrades.
- 2026-12-17: Verify operator-provided standing permissions independently of one-run authorization.
