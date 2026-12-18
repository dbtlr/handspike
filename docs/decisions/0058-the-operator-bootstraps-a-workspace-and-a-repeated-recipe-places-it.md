---
type: adr
title: "ADR-0058 - The operator bootstraps a workspace, and a fleet recipe repeated for each workspace places it on a Node"
description: "Bootstrapping a new workspace is the operator's work, done once with the operator's own tools. Placing a workspace on a Node is a recipe the fleet writes once and repeats for each workspace, through a general way to repeat declarations in core composition. Handspike ships no workspace lane and no workspace pattern."
status: proposed
created: 2026-12-18
modified: 2026-12-18
---

# ADR-0058 - The operator bootstraps a workspace, and a fleet recipe repeated for each workspace places it on a Node

## Context

[ADR-0006](0006-a-workspace-bootstraps-once-and-links-on-every-node.md) split a workspace into a bootstrap, run once on the Hub, and a link, run on every Node that holds the workspace. Two later records removed what the Hub's bootstrap rested on. [ADR-0047](0047-the-core-owns-primitives-lanes-and-composition-never-policy.md) keeps a fleet's choice of tools out of the core, and a bootstrap is made of such choices: a GitHub owner and visibility, first files, a Mimir project, an entry in a notes vault. [ADR-0057](0057-the-hub-applies-the-fleet-configuration-as-it-stands-and-logs-each-change.md) has the Hub write nothing into the Fleet configuration, so a Hub that created a workspace could not declare it.

Bootstrapping is also conversational. A new workspace needs a name, a summary, a visibility, and a Mimir project key settled with the person who asked for it, and it needs credentials for the outside services, which no declaration can name yet ([ADR-0009](0009-the-hub-holds-secrets-and-extensions-declare-them.md)). The operators who set up workspaces today are AI harnesses that already hold those tools.

Setting a workspace up on a Node is the opposite: the same steps for every workspace, with no questions, safe to repeat. Clone it, trust and install its tools, bind it to its shared records, and register it with the tools the Node runs. A recipe can do each of these with a script step. The Fleet configuration, though, names each step once in a scope, and a variable holds one value, never a list. Setting up ten workspaces means copying each step ten times with different inputs, or writing one script that loops over a list, which folds every workspace into a single check.

## Decision

**Bootstrapping a workspace is the operator's.** The operator, most often an AI harness, creates a new workspace's repository, its first files, and the shared records its integrations need, with its own tools and credentials, outside handspike. Handspike runs no bootstrap and holds no credential for it. An existing repository needs no bootstrap; the operator creates any shared record it lacks in the same way.

**A workspace reaches a Node by being declared.** Once the repository exists, the operator adds an entry for the workspace to the Fleet configuration, in the scopes that select the Nodes that should hold it ([ADR-0005](0005-tags-are-the-only-grouping.md)), and applies. Placing the workspace on those Nodes is planned and applied like any other change ([ADR-0057](0057-the-hub-applies-the-fleet-configuration-as-it-stands-and-logs-each-change.md)), and a Node that was away places it when it catches up.

**Placing a workspace is a fleet recipe, repeated for each workspace.** The fleet writes once the steps that set a workspace up on a Node, with the workspace's name, remote, and settings as named inputs, and repeats them for each entry. Which steps those are is the fleet's: a clone, `mise trust` and installing the workspace's tools, binding it to its Mimir project, registering it as a T3 Code project, or none of these. Each step is an ordinary step ([ADR-0047](0047-the-core-owns-primitives-lanes-and-composition-never-policy.md)), checked before it changes anything, so placing a workspace is safe to repeat. A Node clones with its own git credentials.

**Core composition gains a general way to repeat declarations.** A fleet declares a set of declarations once, with named inputs, and lists entries that each supply the inputs. Each entry becomes its own declarations, with their own plan lines, checks, drift reports, and change-log entries. An entry composes as a script step does: a scope places it, and a narrower scope replaces it as a unit by name. Its inputs take variables. Repetition substitutes inputs and expands entries; it has no conditions. Repetition is not specific to workspaces. Any recipe that the fleet repeats over a list, such as skills or harness entries, can use it. The format is settled, and recorded, by the work that builds it.

**Handspike ships no workspace lane and no workspace pattern.** Placing a workspace tracks nothing a script step's check cannot answer, so it does not need a lane. The `handspike-recipes` skill carries a worked workspace recipe, which its tests compose through the engine, so an operator learns the shape. A worked example is text a fleet copies into its own configuration, not a pattern a fleet opts into by name. A pattern can follow once several fleets write the same recipe.

**Removing an entry leaves the workspace in place.** Removing a script step leaves its resources where they are ([Run script steps](../fleet-configuration.md#run-script-steps)); a declaration of another kind in a repeated set is withdrawn as its kind is. Handspike never deletes a clone on its own. A fleet that wants a workspace gone from a Node declares its absence, and its recipe's `down` decides what that means, for example refusing while the clone has work that is not pushed.

### Starting a new workspace

An operator on the Hub's machine, where it can edit the Fleet configuration folder and run the Hub's `node plan` and `node apply` ([ADR-0046](0046-a-cli-request-acts-on-its-own-node-and-apply-pushes-the-plan-it-showed.md)), is asked once for a new workspace:

1. It settles the workspace's details with the person who asked, and creates the repository, its first files, and its shared records with its own tools.
2. It adds the workspace's entry to the scopes of the Nodes that should hold it.
3. It plans each of those Nodes, shows the plan, and applies it. The Hub pushes the placing steps to each Node that is connected. A Node that is away is marked behind, and the Hub finishes the apply when the Node next reports ([ADR-0031](0031-the-hub-plans-and-pushes-runs-of-operations.md)), unless a network hold has paused catch-up ([ADR-0056](0056-network-recovery.md)). The Hub cannot plan a Node until it has a report to plan from, so the operator plans and applies a Node that has never reported once a report lets the Hub plan it.

For an existing repository, the operator skips creating the repository, creates any shared record it lacks, and continues at step 2.

## Considered options

- **The Hub bootstraps, as ADR-0006 planned.** It puts the fleet's choice of services into the core, needs credentials the Hub cannot hold yet, and still needs an operator to answer the bootstrap's questions.
- **Bootstrap as a procedure run on the Hub.** It fits the one-time work, but it waits on procedures and on declared secrets, and the questions remain the operator's. A fleet can still write one once procedures exist.
- **A workspaces lane.** A built-in workspace list would clone, keep the hands-off rules of the retired [ADR-0022](0022-a-workspace-is-a-declared-clone-whose-mise-config-handspike-trusts.md), and report clones nobody declared. The fleet's own steps for each workspace would still need repeating, and a clone tracks nothing that a step's check cannot answer.
- **A shipped workspace pattern.** It would cover a clone and the hands-off rules, or also mise and T3 Code. Only one fleet exists to learn the shape from, and the fuller version is the policy ADR-0047 removed.
- **No repetition: copy the steps for each workspace, or loop in one script.** Copies grow with every workspace, and a loop reports one check for all of them. ADR-0047 reads a growing script as the sign that a piece is missing.

## Consequences

- Placing a workspace waits on repetition. Until it lands, a fleet copies its steps for each workspace.
- Placing a workspace on other Nodes uses the Hub's `node plan` and `node apply` on the Hub's machine; a CLI request reaches only its own Node ([ADR-0046](0046-a-cli-request-acts-on-its-own-node-and-apply-pushes-the-plan-it-showed.md)). Whether a Node other than the Hub may change it stays open, as [ADR-0057](0057-the-hub-applies-the-fleet-configuration-as-it-stands-and-logs-each-change.md) leaves it, so no request asks the Hub to add a workspace.
- A clone that a Node already holds is used in place. Whether a step pulls, switches branches, or rewrites a remote is the fleet recipe's choice, written in its steps.
- A workspace's shared records live with their own tools. Handspike does not create, check, or report them.

## Changes to earlier decisions

- [ADR-0006](0006-a-workspace-bootstraps-once-and-links-on-every-node.md) is superseded. Its split between work done once and work done on each Node stands, restated above. Its bootstrap on the Hub, its declaration of integrations at the fleet level, and its rule that the Hub creates a declared repository's missing shared records are withdrawn.
- [ADR-0047](0047-the-core-owns-primitives-lanes-and-composition-never-policy.md), composition. Declarations compose by selection, substitution, and repetition. Repetition expands entries and adds no conditions.
- [ADR-0014](0014-the-cli-is-a-remote-control-for-the-hub.md), its example of a need the CLI serves. No request adds a workspace to the Node it is sent from; the operator declares the workspace.
- [ADR-0015](0015-grants-set-what-a-node-may-ask.md), its workspace examples: the grant to create and add workspaces, a Node adding a workspace to itself, and the reason it gives for rejecting "Only the Hub may ask". No request creates or adds a workspace; the operator declares it.
- [ADR-0031](0031-the-hub-plans-and-pushes-runs-of-operations.md), its example of a prerequisite. Placing a workspace is the fleet's steps, and what waits on what is declared in them, such as an input that names another step's output, not built into a planner.
