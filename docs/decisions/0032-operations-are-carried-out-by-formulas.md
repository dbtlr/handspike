---
type: adr
title: "ADR-0032 - Operations are carried out by formulas, which never guess"
description: "A formula is code that says how to reach one kind of desired state: its inputs, a probe, a check, how to apply it, and a verification. It runs through an executor, locally on an Agent or over SSH from the Hub, and fails with what it found when a machine does not match what it knows. Operators write their own in the Fleet configuration."
status: proposed
created: 2026-11-25
modified: 2026-12-08
---
# ADR-0032 - Operations are carried out by formulas, which never guess

## Context

An operation states a desired state ([ADR-0031](0031-the-hub-plans-and-pushes-runs-of-operations.md)). Something has to know how to reach it: which tool to use, in what order, and how to tell that it worked. In `hq` that knowledge was spread through one handler per operation kind. In `fleet`, bringing a new machine into the fleet was an AI exploring the machine and working out how to apply things from what it found. Real machines will not always be clean, and a fleet tool has to act the same way every time.

## Decision

An operation names a **formula** and gives it inputs. A formula is everything handspike knows about reaching one kind of desired state. It has five parts.

| Part | What it does |
|---|---|
| Inputs | A schema for the desired state the operation carries. |
| Probe | Reads the current state, and the facts the formula depends on, such as the operating system or which firewall tool is installed. |
| Check | Compares what the probe found with the inputs. When the desired state already holds, the operation completes with nothing changed. |
| Apply | Runs fixed programs with their arguments, in order, chosen from the probed facts ([ADR-0017](0017-handspike-drives-native-tools.md)). |
| Verify | Probes again after applying and confirms the check now passes. |

A program that fails while applying, or a verify that does not pass, fails the operation, and nothing more of it runs. A formula may apply several of its own operations in one program call, such as installing several packages at once; then each operation's verify alone decides whether it completed, so one bad package fails only itself, and the call's output is the detail of each. A simple formula, such as setting firewall rules, runs a few programs. A complex one, such as linking a workspace, runs more. Both have the same five parts.

**A formula never guesses.** When the probe finds a shape the formula does not recognize, the operation fails, and its detail carries everything the probe found, redacted ([ADR-0031](0031-the-hub-plans-and-pushes-runs-of-operations.md)), up to the bound on a status's detail, past which it is cut with a note of how much ([ADR-0044](0044-the-hub-pushes-a-run-in-one-call-and-the-agent-logs-each-status.md)). The formula does not improvise. Working out what to do on an unfamiliar machine is a job for an Orchestrator, over SSH, and what it learns becomes a new formula or a new case of an existing one.

**Formulas are code.** A formula is TypeScript written against handspike's published formula interface. Handspike's providers and extensions supply the built-in formulas ([ADR-0007](0007-extensions-are-packages-on-a-data-contract.md)). A provider brings its formulas together with the planner that uses them, and states what that planner needs: the part of the Fleet configuration it reads, and the observed state it compares it with. Its planner produces one operation for each thing whose desired state does not hold, names the formula that reaches it, and gives it the other operations it depends on. One provider's reading of the configuration and of the Node is shared by all of its formulas, so a provider whose things are read in one pass, such as every Homebrew formula from one `brew info`, reads them once.

**A formula states the privilege it needs.** The planner gives an operation to the Node's Agent when the Agent's privilege covers it, makes it attended when it needs more, and gives it to the Hub over SSH when it changes SSH access, which includes sudo rules, or belongs to the lockdown that ends making a machine a Node ([ADR-0033](0033-the-hub-makes-a-machine-a-node-over-ssh.md)).

**Operators write their own.** A fleet's own formulas, with the planners that use them, live in a `formulas/` folder of the Fleet configuration, written against the same interface. The Hub type-checks and bundles them when it releases a configuration, and pushes the bundle to each Agent that holds an older one. An Agent loads the bundle beside its built-in formulas, and each run uses the bundle it was planned against ([ADR-0031](0031-the-hub-plans-and-pushes-runs-of-operations.md)). Handspike teaches operators, and the harnesses that help them, to write formulas with a skill, so that a fleet's differences become formulas and not exceptions.

**A formula runs through an executor.** A formula never starts a program itself: it asks the executor it was handed to run each probe and program. An Agent hands formulas a local executor. The Hub hands them an SSH executor for a Satellite ([ADR-0016](0016-a-satellite-has-no-agent-and-the-hub-acts-on-it-directly.md)), for a machine it is making a Node through its lockdown, and for an operation that changes SSH access on a Node ([ADR-0033](0033-the-hub-makes-a-machine-a-node-over-ssh.md)). The same formula describes a change wherever it runs.

**An Agent reports the formulas it holds,** with their versions and the version of the fleet's bundle, so the Hub plans only operations it can carry out. An operation names its formula's version as well as its name, and the Agent carries it out only with that exact version. A formula's inputs schema rejects a key it does not know. The desired state an Agent keeps names the formula version that reached it, and a bundle names the handspike version that built it ([ADR-0040](0040-the-hub-brings-every-agent-and-cli-to-its-version.md)).

**The check is also how drift is found.** Whoever carried out an operation keeps the desired state it reached, the latest for each thing: a later operation on the same thing replaces it, and one that removes the thing retires it. What it keeps is the formula's **recorded form** of that state, which the formula makes from the operation's inputs and what its last probe found. Secret values in it, and credentials capture redacts, are kept only as fingerprints ([ADR-0028](0028-capture-redacts-credentials-and-keeps-a-fingerprint.md)); a recorded form in which redaction would still change something, capture's redaction or the formula's own, is not kept, and its thing is reported as unchecked. The formula states how to probe for its recorded form and how to check it; a formula that states nothing keeps its inputs as they are, and re-checks them with its own probe and check. A formula whose operations reach no state of their own, such as one that only moves things other operations keep to their latest release, keeps nothing. Re-running those checks on a schedule shows whether the thing still matches, and a mismatch is reported as drift. A probe that finds a shape the formula does not recognize reports the thing as unrecognized, and a thing that cannot be checked, because its probe failed or the formula version that reached it is no longer held, is reported as unchecked. When the Agent finds it no longer holds the formula version that reached a thing, it drops the recorded form and keeps a marker in its place, reported as unchecked until a later operation on the thing replaces it; holding that version again does not bring the recorded form back. Drift means the Node moved away from what was reached. For a thing that follows its latest release, the recorded form holds what was reached, and its check asks only whether that is still there: a newer release is not drift. Re-checking reads only the Node: it asks no upstream source and changes nothing. Drift from what was never reached, such as an operation that failed, is found by the Hub when it compares the Node's state with the configuration.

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
- A Node whose Agent is not at the Hub's version receives no run until the Hub brings the Agent to its version ([ADR-0040](0040-the-hub-brings-every-agent-and-cli-to-its-version.md)).

## Changelog

- 2026-11-26: When a formula applies several of its operations in one call, each operation's verify decides it.
- 2026-11-26: A provider, not each formula, states the configuration its planner reads, because one provider's formulas share one reading of the configuration and of the Node. Operator formulas come with their planners.
- 2026-11-30: An operation names its formula's version, the Agent carries it out only with that exact version, and an inputs schema rejects unknown keys. An Agent not at the Hub's version is brought to it before a run reaches it, the desired state an Agent keeps names its formula's version, and a bundle is built again when the Hub's version changes. All from [ADR-0040](0040-the-hub-brings-every-agent-and-cli-to-its-version.md).
- 2026-12-02: A status's detail, and so what a probe found, is cut past a bound, from [ADR-0044](0044-the-hub-pushes-a-run-in-one-call-and-the-agent-logs-each-status.md).
- 2026-12-02: The SSH executor the Hub hands a formula runs the Agent binary's executor code on the far machine ([ADR-0045](0045-the-hubs-ssh-executor-runs-the-local-executor-on-the-far-machine.md)), so it reaches only a machine that can run an Agent build. An appliance Satellite that cannot needs another way for the Hub to act on it. An executor acts as the account the formula's stated privilege selects; a formula that acts as root to manage another account's state is given that account's home.
- 2026-12-08: A formula keeps a recorded form of the desired state it reached, with its own probe and check, which default to its inputs, probe, and check. A recorded form that capture's redaction or the formula's own would still change is not kept, a formula that reaches no state of its own keeps nothing, and a dropped formula version leaves a marker until a later operation. Re-checking reports a thing as drifted, unrecognized, or unchecked, and a newer release of what a Node follows is not drift.
