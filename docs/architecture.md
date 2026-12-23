# Boundaries a change must preserve

## One place plans for the fleet

One Hub plans changes separately for each Node from the Fleet configuration
and the Node’s reported state. The CLI asks the Hub for a plan. The Agent
carries out the operations the Hub sends it.
This gives people and AI operators the same view of the work without copying
the fleet’s configuration to every Node.

The operator owns editing, versioning and restoring the Fleet configuration
folder. An apply leaves it alone. Git is optional.

Use the same scopes to select declarations across lanes. Conflicting choices
at equal priority need an explicit resolution. The order of tags must never
decide which policy a Node gets. [Scope checks](../packages/engine/src/layers/compose.test.ts)

Each plan fixes its declarations, targets and dependencies before anything
runs. The Hub expands named recipes into ordinary declarations first. A
reference between them carries a known value and the work that must succeed
first, never ownership of a target. A result discovered on the Node can feed
another step, but it cannot add work, redirect a declared target or change
the dependency graph. For each step, package, file, link, setting and job of a named
recipe, the plan identifies the uses and scopes that placed it and the recipe
references or step outputs that make it wait. It omits the values they carry. Regrouping declarations
preserves their checks, inputs and prerequisites. Step names follow the grouping. When a plan replaces
a step name with a new name for an otherwise identical step, it shows a move. The Agent then keeps the
step's check, with its drift history, under the new name, and the Hub renames its drift record. When
the plan cannot pair the names exactly once, or the Agent does not hold the move formula, the plan
retires the old check and checks the new name first.
Only explicit absence on the declaration that manages a step's target removes it.
The plan refuses that removal while a present declaration still waits for the
target, and refuses an absent step whose check, check account and inputs match a
present one, naming both sources. When a consumer and its target are both
absent, the consumer goes first, and a failed consumer keeps the target.
[Recipe checks](../packages/engine/src/layers/recipes.test.ts) · [Removal checks](../packages/engine/src/layers/recipe-removal.test.ts) · [Recipe plans](../apps/hub/src/apply/recipes.test.ts) · [Moves](../apps/agent/src/runs/recipe-moves-round-trip.test.ts) · [Removals](../apps/agent/src/runs/recipe-removal-round-trip.test.ts)

## A report can finish an apply

Planning a Node’s Fleet configuration is read-only. A reviewed digest binds
the immediate push. If the Node is away during an apply, the Hub remembers
that it is behind.
Both the Node and the folder can change while it sleeps.
An apply that only starts drift checks does not leave a Node behind, so no
catch-up follows it and writes over a later edit.
[Checks and later edits](../apps/agent/src/runs/files-round-trip.test.ts)

A run can leave work that may still go on, such as a script that outlived the
Agent. Its outcome is unknown, and the Hub starts no catch-up for the Node until
an operator applies again, also when that apply finds nothing to send. When a
procedure's run left it, a later run or rollback of the same procedure on that Node
ends it too. Nothing else does: not a report, a missed stage, another procedure or
a new pairing. A cut-off file, link, setting or step move holds nothing, so
catch-up looks at it and finishes it.
[Unknown outcomes](../apps/hub/src/apply/finisher.test.ts)

On a later report the Hub plans again from the current folder and fresh
observations. **Later edits to routine work can reach a behind Node without
another apply.** An edit to a declaration that a procedure lists is the
exception: it waits for its stage's release. Attended work waits for an operator. A report from a settled
Node can reveal drift without starting an apply.
[Both cases](../apps/agent/src/runs/scripts-round-trip.test.ts)

## A procedure orders work across Nodes

A procedure is the one place where work on one Node waits for work on
another. The Hub alone holds that order. An Agent receives each stage as an
ordinary run for its own Node and learns nothing about the other Nodes.

One approval covers a whole procedure run. It binds the procedure, its input
values, the Nodes of each stage, each step as its Node will receive it, with
its down, each listed declaration as its Node composes it and each part that
a stage's last release recorded and the Node no longer declares.
The Hub compares the folder with the approval again before each stage and
stops at a difference. It never follows an edit made after the approval, and
it never asks for a second approval part way.
[What the digest binds](../apps/hub/src/procedures/plan.test.ts) · [For listed declarations](../apps/hub/src/procedures/rollout-plan.test.ts)

A stage starts only after the stage before it has succeeded on every one of
its Nodes. A failure, a Node that stays away or an outcome the Hub cannot
establish stops the procedure. It starts no later stage, and nothing
resumes it but a new approval.
[Stages and stops](../apps/hub/src/procedures/runner.test.ts)

A declaration that a procedure stage lists reaches a Node only as that stage
has released it. Every path that plans for a Node applies the hold: an
operator's plan, a request from the Node's CLI and catch-up. A procedure
file the Hub cannot read refuses every plan and never drops a hold. A stage's part
for a Node carries only its listed declarations, because the approval binds
only those. The Hub records a release before it sends the stage's work, and
no failure withdraws it: only a later release replaces it. A Node that
misses a last stage is behind and catches up from the release.
[What a list holds](../apps/hub/src/rollouts/holds.test.ts) · [Holds and Nodes that are behind](../apps/hub/src/rollouts/behind.test.ts) · [Releases and the last stage](../apps/hub/src/procedures/rollout-runner.test.ts) · [Drift and catch-up](../apps/agent/src/runs/rollout-round-trip.test.ts) · [Across two Nodes](../packages/test-rig/src/rollout.rig.test.ts)

A procedure's step is work of one procedure run, never a declaration of a
Node's state. No check-in monitors it, no catch-up delivers it, and a report
never starts it. An action runs at most once in a procedure run: when its
outcome is unknown, neither the Agent nor the Hub runs it again.
[Actions and restarts](../apps/agent/src/runs/procedures-round-trip.test.ts)

A rollback takes back only what its attempt applied, and only under an approval
that binds each down. A failed step is the one stop that rolls back without
another command, and only when the Hub knows how every step of its stage
ended. After any other stop, the operator plans and approves the rollback. A
down whose outcome is unknown is never run again without a new approval. A
rollback never withdraws a release and never writes to the Fleet
configuration: the operator restores an earlier declaration.
[What rolls back and what stops it](../apps/hub/src/procedures/rollback.test.ts) · [Downs on a Node](../apps/agent/src/runs/rollback-round-trip.test.ts) · [Across two Nodes](../packages/test-rig/src/rollback.rig.test.ts)

The Hub records a procedure's progress before it acts on it, so that a
restarted Hub settles what it already sent before it sends anything more.
A step's outputs stay on its Node, and nothing keeps them for a down.
[Restarts of the Hub](../apps/hub/src/procedures/runner.test.ts) · [Across two Nodes](../packages/test-rig/src/procedures.rig.test.ts)

## Permission has a scope and a lifetime

Pairing identifies a specific Agent. A CLI request speaks for its own Node,
and the Hub checks its grant to apply. The operator on the Hub can target
other Nodes, and only the operator on the Hub starts a procedure. A new way
to ask for work must preserve those distinctions.
[Request checks](../apps/handspike/src/hub/requests.test.ts)

What the Hub still owed under a pairing ends with it. The Hub no longer calls
the Agent on a machine it no longer trusts, so the automatic upgrades and the
jobs already there go on until someone stops them on the machine. The Hub's SSH
access is separate and stays. When a Node is paired again or revoked, the Hub
settles its open runs, stops the procedures that have it among their Nodes, and
sends nothing that it was owed until an operator applies. The other Nodes of a
procedure stopped so finish the step at work and start no other, and catch up
on a last stage that was released. The Hub replaces no program over an SSH
route on a machine that does not prove the current pairing. A request is
checked again after its body arrives and as it takes effect. A new pairing can
be a new machine or the same one with new credentials, and the Hub cannot tell
which. It keeps what a procedure did there, and only the operator says whether
a rerun or a rollback still applies.
[Ended pairings with a Node](../apps/agent/src/runs/pairing-end-round-trip.test.ts) · [Requests in flight](../apps/hub/src/requests/held-requests.test.ts) · [Which machine it is](../apps/hub/src/procedures/machines.test.ts)

The Agent works as the managed account. Discovering a need for sudo grants
no permission to use it, and neither the Hub nor the Agent ever changes the
managed account's sudo rules.
One-run sudo authorization expires with the run. An operator who gives the
managed account full passwordless sudo has granted standing permission: work
that needs root then runs without a password in applies, catch-up, scheduled
upgrades and drift checks. An operator still starts every change to a
scheduled job, and approves a job for another account and a network change. The
approval of a procedure run is that approval for the network changes its
steps declare, and for the job changes, the jobs for another account and the
network changes in the declarations its stages list. The proof of a fresh
connection still follows each network change. The Hub plans from the Agent's latest reading of
sudo's rules. Before acting, the Agent reads them again or leaves the refusal to
sudo itself. An answer it cannot establish grants nothing. Independent work, such as
scheduled package upgrades, stays within the permission the Node actually
received. An edit on the Hub cannot revoke that permission while the Node
is offline. [Offline checks](../apps/agent/src/runs/updates-round-trip.test.ts)

## Keep a way back in

The Agent opens the authenticated, encrypted connection the Hub uses for
calls. A Node needs only a route out. SSH access is separate and optional.
Preserve a way to update a paired Agent that missed releases, even when
ordinary work is incompatible. [Version checks](../packages/api/src/version.test.ts)

An existing connection can survive a change that breaks the next login.
After a network change, prove a fresh connection and any managed SSH login.
After failed verification, resuming work also needs fresh approval. The
Agent keeps the hold until then, whatever its Hub lost. The Hub takes up a hold
it did not record from the Agent's report, and no report ends one. A
restored Hub can likewise appear healthy while trusting a revoked Node, or
while it is about to repeat work that already ran. When trust records disagree,
wait for operator confirmation, and then resume no work from before it.
[Recovery checks](../apps/agent/src/runs/scripts-round-trip.test.ts) · [Holds the Hub did not record](../apps/agent/src/runs/network-hold-round-trip.test.ts) · [Restore checks](../apps/hub/src/store/restore.test.ts) · [Restores with a Node](../apps/agent/src/runs/restore-round-trip.test.ts)

## Verify what happened

An observation can be stale. Check the real target before changing it and
verify the result, with the same meaning for paths and operations locally
and over SSH. A check that cannot run leaves the outcome unknown. So does a
program that may still run past its time limit. After one in a pushed run, the
rest of that run is skipped, and the Hub starts no catch-up until an operator
applies again, or runs or rolls back the procedure that left it. The Agent's own work goes on under its own permission: scheduled
upgrades, installed jobs and drift checks, which change nothing. An upgrade whose
own outcome is unknown waits for an operator's apply. It does not hold the Hub's
catch-up.
[Formula checks](../packages/engine/src/formula/run.test.ts) · [Time limits](../packages/engine/src/formulas/launcher.test.ts) · [Package time limits](../packages/engine/src/packages/time-limit.test.ts) · [Upgrades on hold](../apps/agent/src/runs/updates.test.ts) · [Shared executor checks](../packages/engine/src/executor/contract-suite.ts)

A lost reply can mean the work already ran. Resolve the original push
before sending a new run. On reconnect, replay reports without repeating
the work. Show gaps when the history cannot be recovered.
[Reconnect checks](../apps/agent/src/runs/connection-round-trip.test.ts)

Permission to use a secret gives no permission to disclose it. Keep secrets
out of plans, history, stored checks and results. Prefer evidence that omits
sensitive data at the source, such as a file digest in place of its contents.
Redaction can miss unfamiliar values.
[Capture and replay checks](../apps/agent/src/report/report-round-trip.test.ts)
