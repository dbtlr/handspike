---
description: Handspike's domain model. The terms used in its code, documentation, and decision records, with the words to avoid for each.
---

# Handspike Glossary

Handspike manages the configuration of a single machine and of a distributed fleet. These terms describe what it manages and how a change travels.

## The fleet

**Fleet**:
One Hub and the Systems paired to it.

**Hub**:
The one controlling System of a fleet, and the service it runs. It holds the Fleet configuration, the recorded state of every System, the secrets, and the keys that reach every System.
_Avoid_: Center, controller, master, server

**System**:
A machine that handspike manages. The Hub is also a System.
_Avoid_: Host, node, machine, box

**Client**:
The handspike service that runs on a System, paired to the Hub, and makes the changes to that System.
_Avoid_: Agent, worker, minion

**CLI**:
The handspike program an operator or agent runs. It sends requests to the Hub and does no work itself.
_Avoid_: Client, controller, remote

**Request**:
Something the CLI asks the Hub to do, carrying the identity of the System it was sent from.
_Avoid_: Command, call

**Grant**:
A named ability, declared at a scope, that lets a System make one kind of request.
_Avoid_: Permission, role, capability

**Identity**:
The stable name by which the Hub addresses a System.
_Avoid_: Hostname, address

**Pairing**:
The one-time exchange in which a Client or a CLI redeems a token from the Hub and receives its credential.
_Avoid_: Enrollment, registration

**Tag**:
A label a System declares. Tags are the only way to group Systems.
_Avoid_: Role, group

## Configuration

**Fleet configuration**:
The repository that states what every System in a fleet should look like.
_Avoid_: Config repo, desired state, manifest

**Scope**:
A level at which configuration is declared: the fleet, an operating system, a tag, or one System.
_Avoid_: Layer, level

**Declaration**:
One statement in the Fleet configuration of something a scope should have.
_Avoid_: Unit, resource

**Transaction**:
One proposed change to the Fleet configuration, isolated from every other change until it is released or dropped.
_Avoid_: Change set, session

**Plan**:
The statement of what a proposed change would do on every System, shown before the change is released.
_Avoid_: Diff, preview, dry run

**Release**:
The moment a planned change becomes the upstream Fleet configuration, and so eligible to reach Systems.
_Avoid_: Deploy, publish

## State

**Observed state**:
What a Client found on its System, declared or not.
_Avoid_: Facts, snapshot, inventory

**Managed item**:
Something on a System that the Fleet configuration declares.

**Unmanaged item**:
Something observed on a System that the Fleet configuration does not declare.
_Avoid_: Foreign, unknown

**Drift**:
A difference between a System's observed state and what the Fleet configuration declares for it.

**Report**:
A Client's message to the Hub stating what it changed or observed.

## Delivery

**Push**:
A run on a System that the Hub starts.

**Pull**:
A run that a Client starts after checking in with the Hub on its schedule.
_Avoid_: Sync, poll

**Operation**:
One typed change a Client makes to its System.
_Avoid_: Action, step, task

**Routine operation**:
An operation that may run with nobody watching, on push or on pull.

**Attended operation**:
An operation that runs only in a push someone started.
_Avoid_: Manual, privileged

## Workspaces

**Workspace**:
A project checkout that exists on one or more Systems.
_Avoid_: Project, repo, clone

**Bootstrap**:
The single step, run on the Hub, that creates a new workspace's repository, its first files, and its shared records.
_Avoid_: Init, scaffold, create

**Link**:
The step, run on each System that holds a workspace, that binds its clone to what bootstrap created.
_Avoid_: Setup, install

**Integration**:
An outside tool that a workspace is bootstrapped into and linked with.

## Extending handspike

**Extension**:
A package that adds a provider, an integration, a kind of service or job, a command, or configuration to handspike.
_Avoid_: Plugin, module, add-on

**Provider**:
The part of handspike or of an extension that captures, plans, and applies one domain of a System.
_Avoid_: Driver, adapter

**Declared action**:
A named command, stated in the Fleet configuration, that handspike runs on request and records.
_Avoid_: Script, task, job

**Harness**:
A coding-agent program installed on a System whose settings, instructions, and skills handspike manages.
_Avoid_: Agent, assistant
