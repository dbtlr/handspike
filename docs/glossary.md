---
description: Handspike’s vocabulary for a fleet, its configuration and the work carried out on each Node.
---

# Handspike Glossary

Use Node for a managed machine and Node.js for the JavaScript runtime.

## The fleet

**Fleet**:
One Hub and the Nodes paired to it.

**Hub**:
The service that plans changes and records reported state for a fleet.
_Avoid_: Center, controller, master, server

**Node**:
A managed machine whose paired Agent has reported to the Hub.
_Avoid_: System, host, machine, box

**Satellite**:
A machine whose Agent has yet to report to the Hub, including a machine without an Agent.

**Agent**:
The service that carries out work on a Node and reports to the Hub.
_Avoid_: Client, worker, minion, daemon

**CLI**:
The Handspike command-line program that sends requests to the Hub for its own Node.
_Avoid_: Client, controller, remote

**Operator**:
A person or AI that uses Handspike to manage a fleet.
_Avoid_: User, agent

**Orchestrator**:
An AI operator that manages a fleet through the Hub.
_Avoid_: Agent, fleet agent

**Request**:
Something the CLI asks the Hub to do, carrying the identity of the Node it was sent from.
_Avoid_: Command, call

**Grant**:
A named ability, declared at a scope, that lets a Node make one kind of request.
_Avoid_: Permission, role, capability

**Identity**:
The stable name by which the Hub addresses a Node.
_Avoid_: Hostname, address

**Agent connection**:
The persistent encrypted connection an Agent opens to the Hub for calls.
_Avoid_: Session, tunnel, socket

**Call**:
Something the Hub asks an Agent to do or to answer, sent over the Agent connection.
_Avoid_: Request, command, message

**Ready**:
The state of a Node that has reported under its pairing, and whose Agent connection is open and answered the Hub's probe.
_Avoid_: Online, healthy, connected

**Pairing**:
The approved exchange that establishes trust between a specific Agent, its Node’s CLI and the Hub.
_Avoid_: Enrollment, registration

**Pairing request**:
An Agent’s request to pair under a particular Node identity.
_Avoid_: Invitation, enrollment request, join request

**Pairing code**:
A one-time secret that identifies a pairing request for approval.
_Avoid_: Token, PIN, password

**Adoption**:
The optional process in which the Hub installs and pairs an Agent over SSH.
_Avoid_: Enrollment, onboarding, provisioning, bootstrap

**Credential**:
A token that identifies the Agent, the CLI or the Hub for a particular pairing.
_Avoid_: Key, password

**Revocation**:
Ending a Node’s pairing on the Hub, with the work the Hub still owed it. What already runs on the machine goes on. SSH access is separate.
_Avoid_: Unpairing, deregistration

**Store**:
The Hub’s encrypted collection of named secrets.
_Avoid_: Vault, keychain, secret manager

**Store key**:
The key that encrypts the entries in the store.
_Avoid_: Master key, passphrase

**Recovery key**:
A copy of the store key that the fleet's owner keeps off the Hub, to rebuild the Hub from a copy of its database.
_Avoid_: Backup key, escrow key

**Trust count**:
A counter that the Hub raises before and with each record of a pairing, a revocation, an approved SSH route or work for a Node, such as a push or the end of a procedure’s stage.

**Restore hold**:
A pause in Hub service when a restored database may be older than the pairings, revocations or work its Hub recorded.
_Avoid_: Lockdown, quarantine

**Trust anchor**:
The certificate by which the Agent and CLI recognize their Hub.
_Avoid_: Root certificate, pinned certificate

**Tag**:
A label used to group Nodes.
_Avoid_: Role, group

## Configuration

**Fleet configuration**:
The folder of declarations that describe how a fleet should be set up.
_Avoid_: Config repo, desired state, manifest

**Scope**:
The level of a declaration, such as a fleet, operating system, tag or Node.
_Avoid_: Layer, level

**Declaration**:
One statement in the Fleet configuration of something a scope should have.
_Avoid_: Unit, resource

**Pin**:
A fixed version in a declaration. In SSH, a pin identifies a trusted host key.
_Avoid_: Lock, freeze

**Plan**:
The changes the Hub proposes for one Node, including work it would hold back.
_Avoid_: Diff, preview, dry run

**Change log**:
The record of planned changes associated with each run the Hub pushes.
_Avoid_: Release log, history

## State

**Observed state**:
What an Agent found on its Node, declared or not.
_Avoid_: Snapshot, or using inventory or facts for all observed state

**Inspection**:
A read-only check of a machine as one account, over SSH before adoption or by the paired Agent afterward.

**Inventory**:
The dated result of inspecting a machine from one account.

**Fact**:
A named answer from inspection that a recipe can require. An unknown answer gives no evidence of absence.

**Managed item**:
Something on a Node that the Fleet configuration declares.

**Unmanaged item**:
Something observed on a Node that the Fleet configuration does not declare.
_Avoid_: Foreign, unknown

**Drift**:
A departure from the state an operation previously reached on a Node.

**Move**:
A planned change that keeps a script step's check and drift history under a new step name, when only the step's name changed. Nothing runs on the Node.
_Avoid_: Rename, re-key

**Outdated**:
A package manager reports a newer release than the installed one. This says nothing about drift or permission to upgrade.

**Candidate**:
The release a package manager offers for an item.

**Eligible update**:
A release that the declaration and the manager allow. It may still require authorization for the run.

**Held update**:
A known update that cannot proceed, with the reason. When the manager cannot establish availability, the result is unknown.

**Capture scope**:
The set of observations the Hub asks an Agent to make on its Node.

**Capture source**:
A named source of observations, such as the files declared for a Node.
_Avoid_: Provider, collector

**Lost coverage**:
The end of drift checks for an item whose formula Handspike has retired.
_Avoid_: Retired drift, orphan

**Behind**:
A Node with outstanding work from an apply or from a last procedure stage it missed, including work waiting for a compatible version.

**State-shift log**:
The Agent’s ordered record of observations, operation statuses and independent activity.
_Avoid_: Event log, journal

**Activity audit log**:
The Hub’s record of attempts, outcomes, job occurrences and hold transitions for a Node.

**Hold**:
A reason a change must wait.

**Network hold**:
A hold on a Node's applies, procedure stages, adoption, server access changes and automatic package upgrades after a network change that was not verified, until fresh checks and a fresh approval clear it. An adoption that did not record the managed account can still finish, because the checks need that account.

**Log identity**:
The identifier of one state-shift log on a Node.
_Avoid_: Log ID, epoch, generation

**Gap**:
A break in a Node's history between one of its Agent's logs and the next, where the Hub cannot know what changed.
_Avoid_: Hole, missing data

**Instance identity**:
The identifier of one running Agent process.
_Avoid_: Process ID, session, boot ID

**Attempt identity**:
The identifier of one attempt to bring a Node to the Hub’s version of Handspike.
_Avoid_: Update ID, job ID, request ID

**Report**:
An Agent’s account of observations, work and drift sent to the Hub.

## Delivery

**Push**:
The Hub sending an Agent the operations of a run that the Agent carries out.

**Check-in**:
A cycle in which the Agent captures its Node’s state and reports to the Hub.
_Avoid_: Sync, poll

**Status call**:
A call to confirm a program’s identity.
_Avoid_: Health, ping, whoami

**Update call**:
A call from the Hub to update the Agent or its Node’s CLI.
_Avoid_: Upgrade, self-update, deploy

**Reinstall**:
Replacement of the Agent and CLI over SSH while retaining the pairing and state.
_Avoid_: Re-adoption, repair, redeploy

**Builds folder**:
The Hub’s collection of Agent and CLI binaries for the platforms it serves.
_Avoid_: Release folder, artifacts, dist

**Run**:
A set of operations and their prerequisites for one machine.
_Avoid_: Job, batch

**Operation**:
One change in a run, carried out by a formula.
_Avoid_: Task, unit

**Operation status**:
Where an operation stands in its run, such as working, completed or skipped.
_Avoid_: State, result

**Formula**:
Core code that probes, checks, applies and verifies one kind of change.
_Avoid_: Playbook, module

**Retired formula**:
A formula that Handspike has deliberately stopped supporting.
_Avoid_: Removed formula, dead formula

**Executor**:
The interface a formula uses to examine and change a machine locally or over SSH.
_Avoid_: Runner, transport

**Barrier**:
An operation whose failure stops the rest of its run.

**Routine operation**:
Work eligible to run unattended, including during catch-up.

**Attended operation**:
Work that requires a run an operator starts and follows.
_Avoid_: Manual, privileged

**Full passwordless sudo**:
A Node's sudo rules letting the managed account run every command as root without a password.
_Avoid_: Root access, admin rights

## Workspaces

**Workspace**:
A fleet’s name for a project it sets up on Nodes, with whatever parts the fleet chooses, such as a checkout, a toolchain or an editor registration. Handspike has no built-in workspace.
_Avoid_: Repo, clone

**Bootstrap**:
The one-time work, outside Handspike, of creating a project in the first place: its repository, initial files and shared records.
_Avoid_: Init, scaffold, create

**Integration**:
An outside tool that a fleet uses with its workspaces.

**Placing a workspace**:
Setting up an existing project on a Node through the fleet’s recipes.
_Avoid_: Linking a workspace

## Recipes and lanes

**Primitive**:
A basic declaration for a file, a link, a key in a structured file or a script.
_Avoid_: Resource, module

**Link**:
A symbolic link declared for a Node.

**Lane**:
An interface for one kind of upkeep across native tools, such as packages or scheduled jobs.
_Avoid_: Provider, plugin

**Lane adapter**:
The part of a lane that drives one tool, such as one package manager, and reports what that tool says.
_Avoid_: Driver, extension

**Job**:
A command and schedule maintained on one Node.

**Occurrence**:
One due time of a job, including a missed or skipped start.

**Recipe**:
A fleet’s combination of declarations that describes how to set something up.
_Avoid_: Formula, playbook, extension

**Variable**:
A value declared once in the Fleet configuration and named from other declarations.
_Avoid_: Parameter, setting

**Step**:
A named piece of work in a recipe or a procedure, with an apply, an optional down and, except for an action, a check.
_Avoid_: Task, job

**Procedure**:
A fleet’s named, ordered list of stages that an operator starts on the Hub, with a value for each of its inputs.
_Avoid_: Runbook, playbook, workflow

**Stage**:
One part of a procedure: steps to run on the Nodes it selects, or listed declarations to release to them. It starts only after the stage before it has succeeded on all of its Nodes.
_Avoid_: Phase, wave

**Action**:
A procedure step with no check. Nothing can tell whether its work is already done.
_Avoid_: Command, task

**Listed declaration**:
A declaration that a procedure stage names in its rollout, so that a change to it reaches the stage’s Nodes only when that stage releases it.
_Avoid_: Pinned declaration, gated declaration

**Release**:
A stage’s record, made when a procedure run reaches it, of the exact text of each listed declaration that its Nodes may now take.
_Avoid_: Version, deployment, rollout

**Procedure run**:
One start of a procedure, from the operator’s approval to the stage where it completes or stops. Each stage’s work on a Node is a run.
_Avoid_: Execution, job

**Attempt**:
The runs of one procedure, with every rollback of them, from a first start until the procedure completes or is rolled back. A run that starts after a run or a rollback stopped continues the attempt.
_Avoid_: Session, transaction

**Rollback**:
The taking back of an attempt’s work: the downs of the steps it applied, run in reverse order. A released declaration is not part of it.
_Avoid_: Revert, undo, restore

**Repeat**:
A named group of steps declared once and placed once for each of its entries.
_Avoid_: Template, loop, pattern

**Repeat entry**:
One named use of a repeat, with the values for its inputs.
_Avoid_: Instance, item

**Named recipe**:
A recipe a fleet declares once in `recipes.yaml`, with inputs, and places through each of its uses.
_Avoid_: Module, template, workspace type

**Use**:
One placement of a named recipe, with a value for each of its inputs. A use can contain other uses.
_Avoid_: Instance, call

**Addition**:
A use added to one particular use of a named recipe, without editing the recipe.
_Avoid_: Extension, override, mixin

**Recipe reference**:
A `{ref: …}` that supplies a use or a recipe step with a value known at planning time and the declarations that must succeed first: steps, packages, files, links or keys. The declaration that manages the target keeps ownership. A step output becomes available during execution.
_Avoid_: Output, link, binding

**Withdraw**:
To stop declaring something. Handspike stops managing it and leaves files, links, packages and what steps made in place. A withdrawn job is removed, and so is a key value the Agent added and can still verify.
_Avoid_: Uninstall, delete

**Remove**:
To declare something absent, so that Handspike takes it off the Node. A script step is removed by its down.
_Avoid_: Withdraw, retire

**Down**:
The part of a step that takes its work back. A recipe step’s down removes what the step manages when its absence is declared, and a procedure step’s down runs in a rollback.
_Avoid_: Rollback script, undo

**Pattern**:
A named setup Handspike ships that a fleet can opt into, such as the server pattern for adoption.
_Avoid_: Preset, template, default

**Harness**:
An AI coding program that can act as an operator.
_Avoid_: Agent, assistant

**Skill**:
A set of instructions a harness loads from a folder containing `SKILL.md`.
