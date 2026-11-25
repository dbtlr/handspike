---
type: adr
title: "ADR-0032 - Operations are carried out by formulas, which never guess"
description: "A formula is code that says how to reach one kind of desired state: its inputs, a probe, a check, steps, and a verification. It runs through an executor, locally on an Agent or over SSH from the Hub, and fails with what it found when a machine does not match what it knows. Operators write their own in the Fleet configuration."
status: proposed
created: 2026-11-25
modified: 2026-11-25
---
# ADR-0032 - Operations are carried out by formulas, which never guess

## Context

An operation states a desired state ([ADR-0031](0031-the-hub-plans-and-pushes-runs-of-operations.md)). Something on the machine has to know how to reach it: which tool to use, in what order, and how to tell that it worked. In `hq` that knowledge was spread through one handler per operation kind. In `fleet`, bringing a new machine into the fleet was an AI exploring the machine and working out how to apply things from what it found. Real machines will not always be clean, and a fleet tool has to act the same way every time.

## Decision

An operation names a **formula** and gives it inputs. A formula is everything handspike knows about reaching one kind of desired state. It has five parts.

| Part | What it does |
|---|---|
| Inputs | A schema for the desired state the operation carries. |
| Probe | Reads the current state, and the facts the formula depends on, such as the operating system or which firewall tool is installed. |
| Check | Compares what the probe found with the inputs. When the desired state already holds, the operation completes with nothing changed. |
| Steps | An ordered list of fixed programs with their arguments, chosen from the probed facts ([ADR-0017](0017-handspike-drives-native-tools.md)). |
| Verify | Probes again after the steps run and confirms the check now passes. |

A simple formula, such as setting firewall rules, has a few steps. A complex one, such as creating a workspace, has more. Both have the same five parts.

**A formula never guesses.** When the probe finds a shape the formula does not recognize, the operation fails, and its detail carries everything the probe found. The formula does not improvise. Working out what to do on an unfamiliar machine is a job for an Orchestrator, over SSH, and what it learns becomes a new formula or a new case of an existing one.

**Formulas are code.** A formula is TypeScript written against handspike's published formula interface. Handspike's providers and extensions supply the built-in formulas ([ADR-0007](0007-extensions-are-packages-on-a-data-contract.md)).

**Operators write their own.** A fleet's own formulas live in a `formulas/` folder of the Fleet configuration, written against the same interface. The Hub type-checks and bundles them when it releases a configuration and delivers the bundle to Agents with it. An Agent loads the bundle beside its built-in formulas. Handspike teaches operators, and the harnesses that help them, to write formulas with a skill, so that a fleet's differences become formulas and not exceptions.

**A formula runs through an executor.** A formula never starts a program itself: it asks the executor it was handed to run each probe and step. An Agent hands formulas a local executor. The Hub hands them an SSH executor when it acts on a Satellite ([ADR-0016](0016-a-satellite-has-no-agent-and-the-hub-acts-on-it-directly.md)) or makes a machine a Node ([ADR-0033](0033-the-hub-makes-a-machine-a-node-over-ssh.md)). The same formula describes a change wherever it runs.

**An Agent reports the formulas it holds,** with their versions and the version of the fleet's bundle, so the Hub plans only operations the Agent can carry out.

**The check is also how drift is found.** An Agent keeps the inputs of each operation it completed. Re-running those checks on its schedule tells it whether the Node still matches, and a mismatch is reported as drift.

## Considered options

- **Formulas as data files that the Agent interprets.** New behavior would ship as configuration, and the file format would grow into a programming language of its own, which is how general-purpose configuration tools became hard to reason about. Determinism would depend on the format, not on code that can be tested.
- **Formulas only on the Agent, with separate procedures on the Hub for Satellites and new machines.** There would be two ways to describe the same change, and the Hub's procedures would lack the probe, check, and verify discipline.
- **A fleet's formulas published as an npm package that Agents install.** Every change to a fleet's formula would need a package release outside its configuration.
- **Built-in formulas only.** A fleet that differs would need a release of handspike, against the aim that trying something new takes configuration.

## Consequences

- A formula can be tested against a fake executor, with no machine at all.
- A probe that finds an unknown shape stops the change on that machine instead of making a guess on it.
- The formula interface is a published contract. Changing it breaks operators' formulas, so it is versioned with the API.
- Delivering a fleet's formulas ships code from the Hub to every Agent. The Hub already has full control of the fleet, so this adds no new trust, but the bundle must be type-checked before it is released.
