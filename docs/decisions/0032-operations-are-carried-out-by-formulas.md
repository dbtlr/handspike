---
type: adr
title: "ADR-0032 - Operations are carried out by formulas, which never guess"
description: "A formula is code that says how to reach one kind of desired state: its inputs, a probe, a check, how to apply it, and a verification. It runs through an executor, locally on an Agent or over SSH from the Hub, and fails with what it found when a machine does not match what it knows. Each primitive and lane adapter in the core is a formula; a fleet writes recipes, not formulas."
status: proposed
created: 2026-11-25
modified: 2026-12-11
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

**A formula never guesses.** When the probe finds a shape the formula does not recognize, the operation fails, and its detail carries everything the probe found, redacted ([ADR-0031](0031-the-hub-plans-and-pushes-runs-of-operations.md)), up to the bound on a status's detail, past which it is cut with a note of how much ([ADR-0044](0044-the-hub-pushes-a-run-in-one-call-and-the-agent-logs-each-status.md)). The formula does not improvise. Working out what to do on an unfamiliar machine is a job for an Orchestrator, over SSH, and what it learns becomes a recipe, or a new case of an existing formula.

**Formulas are code in handspike's core.** A formula is TypeScript written against handspike's formula interface. Each primitive and each lane adapter is carried out by formulas ([ADR-0047](0047-the-core-owns-primitives-lanes-and-composition-never-policy.md)). A lane brings its formulas together with the planner that uses them, and states what that planner needs: the part of the Fleet configuration it reads, and the observed state it compares it with. Its planner produces one operation for each thing whose desired state does not hold, names the formula that reaches it, and gives it the other operations it depends on. One lane's reading of the configuration and of the Node is shared by all of its formulas, so a lane whose things are read in one pass, such as every package one manager lists at once, reads them once.

**The privilege an operation needs is discovered or declared,** not fixed by its formula ([ADR-0047](0047-the-core-owns-primitives-lanes-and-composition-never-policy.md)): an operation whose program asks for a password at run time is known to need it from then on, and a Node's declaration can name the operations that run elevated. The planner gives an operation to the Node's Agent when the Agent's privilege covers it, makes it attended when it needs more, and gives it to the Hub over SSH when it cannot run through the Agent or a declaration or pattern gives it there ([ADR-0031](0031-the-hub-plans-and-pushes-runs-of-operations.md), [ADR-0033](0033-the-hub-makes-a-machine-a-node-over-ssh.md)).

**Operators write recipes, not formulas.** What a fleet needs beyond the primitives and lanes is a script step in a recipe, kept in the Fleet configuration ([ADR-0047](0047-the-core-owns-primitives-lanes-and-composition-never-policy.md)). A formula is added by changing handspike, so it is reviewed and tested with the core. Handspike teaches operators, and the harnesses that help them, to write recipes with a skill.

**A formula runs through an executor.** A formula never starts a program itself: it asks the executor it was handed to run each probe and program. An Agent hands formulas a local executor. The Hub hands them an SSH executor for a Satellite ([ADR-0016](0016-a-satellite-has-no-agent-and-the-hub-acts-on-it-directly.md)), for a machine it is making a Node, and for the operations a declaration or the server pattern gives it, such as changes to SSH access ([ADR-0031](0031-the-hub-plans-and-pushes-runs-of-operations.md), [ADR-0033](0033-the-hub-makes-a-machine-a-node-over-ssh.md)). The same formula describes a change wherever it runs.

**An Agent reports the formulas it holds,** with their versions, so the Hub plans only operations it can carry out. An operation names its formula's version as well as its name, and the Agent carries it out only with that exact version. A formula's inputs schema rejects a key it does not know. The desired state an Agent keeps names the formula version that reached it ([ADR-0040](0040-the-hub-brings-every-agent-and-cli-to-its-version.md)).

**The check is also how drift is found.** Whoever carried out an operation keeps the desired state it reached, the latest for each thing: a later operation on the same thing replaces it, and one that removes the thing retires it. What it keeps is the formula's **recorded form** of that state, which the formula makes from the operation's inputs and what its last probe found. Secret values in it, and credentials capture redacts, are kept only as fingerprints ([ADR-0028](0028-capture-redacts-credentials-and-keeps-a-fingerprint.md)); a recorded form in which redaction would still change something, capture's redaction or the formula's own, is not kept, and its thing is reported as unchecked. The formula states how to probe for its recorded form and how to check it; a formula that states nothing keeps its inputs as they are, and re-checks them with its own probe and check. A formula whose operations reach no state of their own, such as one that only moves things other operations keep to their latest release, keeps nothing. Re-running those checks on a schedule shows whether the thing still matches, and a mismatch is reported as drift. A probe that finds a shape the formula does not recognize reports the thing as unrecognized, and a thing that cannot be checked, because its probe failed or the formula version that reached it is no longer held, is reported as unchecked. When the Agent finds it no longer holds the formula version that reached a thing, it drops the recorded form and keeps a marker in its place, reported as unchecked until a later operation on the thing replaces it; holding that version again does not bring the recorded form back. Only an explicit retirement ends the checking of a thing. When handspike retires a formula on purpose, the core names it as retired; the Agent then stops checking every thing that formula reached, keeps what it kept for it, changes nothing on the Node, and reports the thing as lost coverage, apart from drift, until a later operation on the thing replaces it. A formula the Agent holds at no version and that is not named as retired is unknown, not retired: absence alone, such as an Agent brought back to an earlier version, is reported as a lost version, as for a formula held at another version. Drift means the Node moved away from what was reached. For a thing that follows its latest release, the recorded form holds what was reached, and its check asks only whether that is still there: a newer release is not drift. Re-checking reads only the Node: it asks no upstream source and changes nothing. Drift from what was never reached, such as an operation that failed, is found by the Hub when it compares the Node's state with the configuration.

## Considered options

- **Formulas as data files that the Agent interprets.** New behavior would ship as configuration, and the file format would grow into a programming language of its own, which is how general-purpose configuration tools became hard to reason about. Determinism would depend on the format, not on code that can be tested.
- **Formulas only on the Agent, with separate procedures on the Hub for Satellites and new machines.** There would be two ways to describe the same change, and the Hub's procedures would lack the probe, check, and verify discipline.
- **A fleet's formulas published as an npm package that Agents install.** Every change to a fleet's formula would need a package release outside its configuration.
- **A fleet's own formulas in the Fleet configuration, bundled by the Hub.** The first version of this record chose it. A fleet's differences are recipes instead ([ADR-0047](0047-the-core-owns-primitives-lanes-and-composition-never-policy.md)), because a formula is where a tool's edge cases live and is tested with the core.

## Consequences

- A formula can be tested against a fake executor, with no machine at all.
- A probe that finds an unknown shape stops the change on that machine instead of making a guess on it.
- The formula interface is internal to handspike. Changing it changes only handspike's own formulas, so it is not versioned with the API.
- A Node whose Agent is not at the Hub's version receives no run until the Hub brings the Agent to its version ([ADR-0040](0040-the-hub-brings-every-agent-and-cli-to-its-version.md)).

## Changelog

- 2026-11-26: When a formula applies several of its operations in one call, each operation's verify decides it.
- 2026-11-26: A provider, not each formula, states the configuration its planner reads, because one provider's formulas share one reading of the configuration and of the Node. Operator formulas come with their planners.
- 2026-11-30: An operation names its formula's version, the Agent carries it out only with that exact version, and an inputs schema rejects unknown keys. An Agent not at the Hub's version is brought to it before a run reaches it, the desired state an Agent keeps names its formula's version, and a bundle is built again when the Hub's version changes. All from [ADR-0040](0040-the-hub-brings-every-agent-and-cli-to-its-version.md).
- 2026-12-02: A status's detail, and so what a probe found, is cut past a bound, from [ADR-0044](0044-the-hub-pushes-a-run-in-one-call-and-the-agent-logs-each-status.md).
- 2026-12-02: The SSH executor the Hub hands a formula runs the Agent binary's executor code on the far machine ([ADR-0045](0045-the-hubs-ssh-executor-runs-the-local-executor-on-the-far-machine.md)), so it reaches only a machine that can run an Agent build. An appliance Satellite that cannot needs another way for the Hub to act on it. An executor acts as the account the formula's stated privilege selects; a formula that acts as root to manage another account's state is given that account's home.
- 2026-12-08: A formula keeps a recorded form of the desired state it reached, with its own probe and check, which default to its inputs, probe, and check. A recorded form that capture's redaction or the formula's own would still change is not kept, a formula that reaches no state of its own keeps nothing, and a dropped formula version leaves a marker until a later operation. Re-checking reports a thing as drifted, unrecognized, or unchecked, and a newer release of what a Node follows is not drift.
- 2026-12-11: Only an explicit retirement ends the checking of a thing. A thing whose formula handspike retired keeps what was kept, is no longer checked, and is reported as lost coverage apart from drift; a formula the Agent does not hold and that is not named as retired is reported as a lost version.
- 2026-12-11: Formulas are the core's: each primitive and lane adapter is one, and a fleet writes recipes, not formulas, so no `formulas/` folder is bundled from the Fleet configuration. The privilege an operation needs is discovered at run time or declared on a Node, not stated by its formula. Providers are lanes. From [ADR-0047](0047-the-core-owns-primitives-lanes-and-composition-never-policy.md). The Hub's SSH executor takes the operations a declaration or the server pattern gives it, not a fixed list.
