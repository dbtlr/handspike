---
type: adr
title: "ADR-0008 - New capability starts as configuration"
description: "Trying something new takes configuration, not a handspike release: declared actions for things with a CLI, formulas for things with a desired state on a machine, OpenTofu modules for things with an API. An extension is for a pattern that has earned typed handling."
status: superseded
superseded_by: ADR-0047
created: 2026-11-24
modified: 2026-12-11
---
# ADR-0008 - New capability starts as configuration

## Context

In `fleet`, managing a new kind of thing meant adding a script to the tool, which was quick because the tool and the configuration shared a repository. With the tool separate, requiring a new extension for each new thing would make experiments slow.

New things come in two shapes. Some have their own CLI and are operated through named actions such as deploy, status, and rotate. Others have an API and a desired state, which Terraform providers already model.

## Decision

Capability is added at the lowest level that works.

| Level | For | How |
|---|---|---|
| Declared action | Things with their own CLI | The configuration declares a thing and its named actions: a command or shell script, the Node it runs on, and the secrets it receives. Handspike exposes each action as a command and over MCP and records each time it runs. On a Node it is carried out as an operation that runs the declared command and nothing else, the one kind of operation that states a command rather than a desired state ([ADR-0031](0031-the-hub-plans-and-pushes-runs-of-operations.md)). There is no plan and no convergence. |
| Formula | Things on a Node or a Satellite with a desired state | A formula in the Fleet configuration's `formulas/` folder, written against handspike's formula interface ([ADR-0032](0032-operations-are-carried-out-by-formulas.md)). It is planned, applied, and checked for drift like a built-in one, with no release of handspike. |
| OpenTofu module | Things with an API and a desired state | One extension drives OpenTofu on the Hub. Its plan appears in the release plan and it applies at release. |
| Extension | A pattern that has earned typed handling | A package against the extension contract ([ADR-0007](0007-extensions-are-packages-on-a-data-contract.md)). |
| Reaching in over SSH | The last resort | An operator acts directly ([ADR-0001](0001-one-hub-and-an-agent-on-every-node.md)). |

Declared actions are themselves an extension, so the extension contract lets an extension define configuration and commands.

Handspike does not try to protect an author from their own command. A declared action is only as safe as what it runs.

## Considered options

- **An extension for every new service.** It makes each experiment a change to handspike.
- **Terraform as the engine for everything.** It manages things that have an API and is weak inside a machine. It runs from one place with no process on the managed machine, so it has no pull and no reporting. Its language is written by hand.

## Consequences

- A declared action cannot show what it will change before it runs. Handspike injects its secrets and records the run.
- OpenTofu runs provider programs while planning, so planning a change can run code from it ([ADR-0002](0002-handspike-acts-only-on-upstream-configuration.md)).

## Changelog

- 2026-12-11: Superseded by [ADR-0047](0047-the-core-owns-primitives-lanes-and-composition-never-policy.md). Declared actions stay, for what has no state to check; the rest of the ladder (fleet formula, OpenTofu module, extension) is replaced by primitives, lanes, recipes, and procedures, and a fleet writes no formulas. No code was built for this record.
