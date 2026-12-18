---
description: Handspike's domain model. The terms used in its code, documentation, and decision records, with the words to avoid for each.
---

# Handspike Glossary

Handspike manages the configuration of a single machine and of a distributed fleet. These terms describe what it manages and how a change travels.

## The fleet

**Fleet**:
One Hub and the Nodes paired to it.

**Hub**:
The one controlling Node of a fleet, and the service it runs. It holds the Fleet configuration, the recorded state of every Node, the secrets, and the keys that reach every Node.
_Avoid_: Center, controller, master, server

**Node**:
A machine whose Agent is paired to the Hub and has reported to it. Handspike manages it through that Agent. The Hub's machine is also a Node. Write the JavaScript runtime as Node.js, so that Node means only a managed machine.
_Avoid_: System, host, machine, box

**Satellite**:
A place the fleet runs things that has no Agent reporting to the Hub, so the Hub acts on it directly. A hosted platform is a Satellite, and so is a machine whose Agent has not reported.
_Avoid_: Agentless node, target, appliance

**Agent**:
The handspike service that runs on a Node, paired to the Hub, and acts on that Node on the Hub's behalf.
_Avoid_: Client, worker, minion, daemon

**CLI**:
The handspike program an operator runs. It sends requests to the Hub and does no work itself.
_Avoid_: Client, controller, remote

**Operator**:
A person or an AI that sends requests through the CLI.
_Avoid_: User, agent

**Orchestrator**:
An AI operator that manages a fleet through the Hub, reaching in over SSH where handspike has no capability yet.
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
The one persistent encrypted connection a paired Agent opens to the Hub and keeps open. It is the only path by which the Hub reaches the Agent.
_Avoid_: Session, tunnel, socket

**Call**:
Something the Hub asks an Agent to do or to answer, sent over the Agent connection.
_Avoid_: Request, command, message

**Ready**:
The state of a Node that has reported under its pairing, and whose Agent connection is open and answered the Hub's probe.
_Avoid_: Online, healthy, connected

**Pairing**:
The exchange in which an operator approves an Agent's pairing request, after which the Agent, the Hub, and the Node's CLI hold their credentials for each other.
_Avoid_: Enrollment, registration

**Pairing request**:
An Agent's ask to be paired as a named Node. It grants nothing until an operator approves it on the Hub.
_Avoid_: Invitation, enrollment request, join request

**Pairing code**:
The one-time secret an Agent makes and shows for its pairing request. An operator gives it to the Hub to approve that request, and it lets the Agent check that the approval came from that Hub. It is not a credential.
_Avoid_: Token, PIN, password

**Adoption**:
The Hub making a machine a Node over SSH, as one run it carries out itself: first contact against the machine's declared host keys, inspection as the login account, placing the Agent in the account the declaration names, and pairing it, with the Hub's own access first when the declaration opts into the server pattern. It ends when the Agent has reported under the pairing the Hub holds.
_Avoid_: Enrollment, onboarding, provisioning, bootstrap

**Credential**:
What a program presents to show which Node it acts for. Pairing makes three for each Node, each a bearer token: the Agent's, which it presents to the Hub; the Hub's, which the Hub presents to that Agent; and the CLI's, which the Node's CLI presents to the Hub. The side that checks one keeps only its hash. The bootstrap credential the Hub uses for its first SSH login to a machine is a secret, not one of these.
_Avoid_: Key, password

**Revocation**:
Ending a Node's three credentials on the Hub, so its Agent and CLI are refused, the Hub no longer calls its Agent, and the Hub leaves the Node out of its work until it is paired again. It leaves the Hub's SSH access to the Node in place.
_Avoid_: Unpairing, deregistration

**Store**:
The Hub's encrypted record of the secrets it keeps, each an entry with a name. Nothing outside the Hub reads it.
_Avoid_: Vault, keychain, secret manager

**Store key**:
The key that encrypts the entries of the store, kept in a file beside the Hub's database and never in it.
_Avoid_: Master key, passphrase

**Recovery key**:
A copy of the store key that the fleet's owner keeps off the Hub, to rebuild the Hub from a copy of its database.
_Avoid_: Backup key, escrow key

**Trust count**:
A number that each approved pairing and each revocation raises, kept in both the Hub's database and a file beside it. A confirmed restore starts it in a new lineage, so a database copied before the confirmation never matches again.

**Restore hold**:
The state of a Hub that finds, when it opens its database, that the database disagrees with the trust file beside it, or records no store key while a store key file or a trust file is beside it. The Hub accepts no credential and starts no work until an operator confirms the restore.
_Avoid_: Lockdown, quarantine

**Trust anchor**:
The certificate by which a caller knows the Hub, which an Agent takes at pairing for itself and its Node's CLI, and the pairing code proves. Its key signs the certificates the Hub serves, and a caller accepts no other.
_Avoid_: Root certificate, pinned certificate

**Tag**:
A label a Node declares. Tags are the only way to group Nodes.
_Avoid_: Role, group

## Configuration

**Fleet configuration**:
The folder that states what every Node in a fleet should look like. The Hub reads it as it stands when it plans. An operator may keep it in git; handspike does not require it.
_Avoid_: Config repo, desired state, manifest

**Scope**:
A level at which configuration is declared: the fleet, an operating system, a tag, or one Node.
_Avoid_: Layer, level

**Declaration**:
One statement in the Fleet configuration of something a scope should have.
_Avoid_: Unit, resource

**Pin**:
The commit or version a declaration names, which holds what is installed until an applied change moves it. The Hub also pins a machine's SSH host keys: it keeps the keys it checked at first contact, and trusts only them until a separate action changes them.
_Avoid_: Lock, freeze

**Plan**:
The statement of what a change would do on one Node. An apply's plan is shown before the Hub pushes it. A plan the Hub makes at a report, to finish an apply, is shown to no one.
_Avoid_: Diff, preview, dry run

**Change log**:
The Hub's record of each change it applies to a Node: the changes a pushed run's plan showed, kept with the run and shown in the activity audit log. It keeps no operation inputs, only each change's description, which for a job writes out its declared command and arguments, and it supports no rollback.
_Avoid_: Release log, history

## State

**Observed state**:
What an Agent found on its Node, declared or not.
_Avoid_: Snapshot, or using inventory or facts for all observed state

**Inspection**:
A read-only check of a machine as one account, over SSH before adoption or by the paired Agent afterward.

**Inventory**:
The dated result of inspection, including the software the account can see. The Hub keeps the latest inventory separately from Node state.

**Fact**:
A named answer from inspection that a recipe can require. An unknown answer gives no evidence of absence.

**Managed item**:
Something on a Node that the Fleet configuration declares.

**Unmanaged item**:
Something observed on a Node that the Fleet configuration does not declare.
_Avoid_: Foreign, unknown

**Drift**:
A difference between a Node's observed state and its desired state. A thing has drifted when the Node moved away from the state an operation reached. A newer release of something a Node follows at its latest is not drift.

**Outdated**:
A package manager reports a newer release than the installed one. This says nothing about drift or permission to upgrade.

**Candidate**:
The release a package manager offers. For apt this is the preferred candidate under the Node’s repository priorities.

**Eligible update**:
A release that the declaration and the manager allow. It may still require authorization for the run.

**Held update**:
A known update that cannot proceed, with the reason. When the manager cannot establish availability, the result is unknown.

**Capture scope**:
What the Fleet configuration has an Agent look at when it captures its Node: the paths of the files and keys it owns, the inventory checks its scripts name, and what each of the Node's lanes reads. The Hub names it in its answer to a report, when it has one for the Node, and the Agent keeps the last one it was given. It is not a Scope, which is a level of the configuration.

**Capture source**:
The stable identity of one capture outcome and of the observed entries in a state-shift log that hold it, such as the files the Fleet configuration declares. A primitive or a lane supplies one or more, and the Agent logs a source's whole result only when it changes.
_Avoid_: Provider, collector

**Lost coverage**:
Said of a thing the Agent kept whose formula handspike retired: it is no longer checked for drift, what was kept for it stays, and nothing on the Node changed. It is reported apart from drift.
_Avoid_: Retired drift, orphan

**Silent**:
Said of a Node whose Agent has not reported for three of its check-in intervals. Whether the Hub can reach the Node is a separate question.
_Avoid_: Offline, down, dead

**Behind**:
Said of a Node whose planned changes have not all completed, because the Hub could not reach it, its run has not ended, or some of its operations did not complete or were held back. A Node whose Agent or CLI is not yet at the Hub's version of handspike is also behind.

**State-shift log**:
The append-only record of every change to a Node's state, the statuses the Agent gives each run's operations, and its independent activity. Each Agent keeps its own log and replays it to the Hub, which keeps the log of every Node. A Node's history is what its log records; the log itself is not called a history.
_Avoid_: Event log, journal

**Activity audit log**:
The Hub's record of change attempts, outcomes, job occurrences and hold transitions on each Node, in the order the Hub recorded them. An independent Agent attempt is identified by its Node, log identity and the sequence of its start. A pushed operation is identified by its run and subject.

**Hold**:
A reason to leave a change waiting. A hold transition records when a hold starts, changes or clears for a subject and source. A restore hold concerns the whole Hub.

**Log identity**:
The random name an Agent gives its state-shift log each time it starts one from nothing, which tells one count of the log's entries from the next.
_Avoid_: Log ID, epoch, generation

**Gap**:
A break in a Node's history between one of its Agent's logs and the next, where the Hub cannot know what changed.
_Avoid_: Hole, missing data

**Instance identity**:
The random name an Agent process holds from its start to its exit, which tells one start of the Agent from another.
_Avoid_: Process ID, session, boot ID

**Attempt identity**:
The random name the Hub gives one attempt to bring a Node to its version of handspike, which the Agent names in its reports from when it completes that attempt until later completed attempts push it out of its record.
_Avoid_: Update ID, job ID, request ID

**Report**:
An Agent's message to the Hub carrying its state-shift log: what it observed, the statuses of its runs, its independent activity, and where its Node has drifted. What an operation changed is reported in its status.

## Delivery

**Push**:
The Hub sending an Agent the operations of a run that the Agent carries out.

**Pull**:
An Agent's check-in with the Hub, on its schedule or when it comes back, after which the Hub pushes to its Node if the Node is behind, unless a run of its has just ended.
_Avoid_: Sync, poll

**Status call**:
The call that answers who the receiver is. The Hub serves one to the Agent and the CLI, which also answers who the caller is. An Agent answers one over its Agent connection, and its 200 answer confirms that it accepts the Hub's credential. It is not an operation status.
_Avoid_: Health, ping, whoami

**Update call**:
The Agent's call through which the Hub brings the Agent and the Node's CLI to the Hub's version of handspike.
_Avoid_: Upgrade, self-update, deploy

**Reinstall**:
The Hub putting the Agent's and the CLI's binaries at its version in place over its own SSH key, and starting the Agent's service again, when the update call did not bring the Node to its version. It keeps the Agent's pairing and state.
_Avoid_: Re-adoption, repair, redeploy

**Builds folder**:
The Hub's folder of the Agent's and the CLI's binaries at its version, one of each for every build target, which the update call and the reinstall place; adoption places only the Agent's.
_Avoid_: Release folder, artifacts, dist

**Run**:
The operations the Hub has carried out on one Node or Satellite together, each with its prerequisites.
_Avoid_: Job, batch

**Operation**:
One typed change to a Node or a Satellite, stating the desired state of one thing, or the command of a declared action, and carried out by a formula.
_Avoid_: Action, task, unit

**Operation status**:
Where an operation stands in its run: pending, working, completed, failed, or skipped. A status an operation ends in, completed, failed, or skipped, carries detail about what happened.
_Avoid_: State, result

**Formula**:
Code in handspike's core that says how to reach one kind of desired state: what to probe, how to check it, how to apply it, and how to verify the result. Each primitive and each lane adapter is carried out by formulas.
_Avoid_: Playbook, module

**Retired formula**:
A formula handspike's core stopped carrying out on purpose, and names as retired. A thing one reached has lost coverage. A formula an Agent does not hold is not retired by its absence alone.
_Avoid_: Removed formula, dead formula

**Executor**:
What a formula runs its probes and programs through: on the Node itself when an Agent runs it, or over SSH when the Hub does.
_Avoid_: Runner, transport

**Barrier**:
An operation whose failure stops the rest of its run.

**Routine operation**:
An operation that may run with nobody watching, in any run.

**Attended operation**:
An operation that runs only in a run someone started and follows, such as the run pushed at once when an operator applies, or the run that makes a machine a Node.
_Avoid_: Manual, privileged

## Workspaces

**Workspace**:
A project checkout that exists on one or more Nodes.
_Avoid_: Project, repo, clone

**Bootstrap**:
The one-time work, done by the operator with its own tools, that creates a new workspace's repository, its first files, and its shared records.
_Avoid_: Init, scaffold, create

**Integration**:
An outside tool that a workspace is bootstrapped into and that each Node holding the workspace is set up with, such as Mimir or T3 Code.

**Placing a workspace**:
Setting a declared workspace up on a Node, through the fleet's own recipe repeated for each workspace.
_Avoid_: Linking a workspace

## Recipes and lanes

**Primitive**:
One of the core's kinds of declaration, stated as data: a file, a link, a key in a structured file, or a script with a check, an apply, and an optional down.
_Avoid_: Resource, module

**Link**:
A symbolic link declared in `files.yaml`. The Agent checks the stored target without following it.

**Lane**:
A pre-built interface in handspike's core for one kind of upkeep, such as packages or scheduled jobs, that tracks what is declared, installed, current, and drifted, whichever tool does the work.
_Avoid_: Provider, plugin

**Lane adapter**:
The part of a lane that drives one tool, such as one package manager, and reports what that tool says.
_Avoid_: Driver, extension

**Job**:
A named command and schedule maintained on one Node. A run can install or remove the schedule. The Node's native scheduler triggers the job locally.

**Occurrence**:
One due time of a job, identified by the Node, job name, installation and scheduled time. A missed time or a skip for overlap is an occurrence even though no command started.

**Recipe**:
What a fleet writes in its Fleet configuration to say how something is set up: declarations of primitives and lanes, composed with tags and variables, with script steps where those fall short.
_Avoid_: Formula, playbook, extension

**Variable**:
A value declared once in the Fleet configuration and named from other declarations.
_Avoid_: Parameter, setting

**Procedure**:
A named recipe of stages, run with inputs, where each stage is steps on the Nodes it selects or a change to the Fleet configuration.
_Avoid_: Playbook, workflow, pipeline

**Step**:
One part of a procedure's stage, carried out as an operation, which can produce outputs and declare a down.
_Avoid_: Task, job

**Down**:
What undoes a step when an apply calls for its absence or a procedure rolls back.
_Avoid_: Rollback script, undo

**Pattern**:
A recipe that handspike ships, which a fleet may use, change, or leave out, such as locking a server down.
_Avoid_: Preset, template, default

**Declared action**:
A named command, stated in the Fleet configuration, that handspike runs on request and records.
_Avoid_: Script, task, job

**Harness**:
An AI coding program installed on a Node whose settings, instructions, and skills handspike manages.
_Avoid_: Agent, assistant

**Skill**:
A folder of instructions in the common `SKILL.md` format that a harness loads when a task needs it. A skill is either written in the Fleet configuration or an outside skill.

**Outside skill**:
A skill taken from another repository at a pinned commit, not written in the Fleet configuration.
_Avoid_: Vendored skill, third-party skill

**Harness rule**:
A standing instruction, written in the Fleet configuration, that a recipe places in a harness's instructions file.
_Avoid_: Prompt, memory

**Harness plugin**:
A package a harness installs from a marketplace, which can carry skills, hooks, subagents, and programs.
_Avoid_: Plugin
