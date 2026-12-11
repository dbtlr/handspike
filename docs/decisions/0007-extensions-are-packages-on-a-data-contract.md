---
type: adr
title: "ADR-0007 - Extensions are packages on a data-in, data-out contract"
description: "An extension is an npm package that receives JSON and returns typed operations and results. Extensions are statically linked first; dynamic loading can follow."
status: superseded
superseded_by: ADR-0047
created: 2026-11-24
modified: 2026-12-11
---
# ADR-0007 - Extensions are packages on a data-in, data-out contract

## Context

Fleets differ in what they integrate with, and no single set of capabilities fits all of them. The core should stay small, and capability that is not core should be shareable between fleets. `fleet` compiled product-specific modules into the tool, which is what made it impossible to reuse.

## Decision

An **extension** adds one or more of these to handspike:

- a provider: capture, plan, and apply for one domain, including the formulas that carry out its operations ([ADR-0032](0032-operations-are-carried-out-by-formulas.md));
- a workspace integration: a bootstrap part, a link part, or both ([ADR-0006](0006-a-workspace-bootstraps-once-and-links-on-every-node.md));
- a kind of service or job;
- a command;
- its own section of the Fleet configuration.

The contract is data in, data out. An extension receives JSON and returns typed operations and results. A formula is code called with an executor ([ADR-0032](0032-operations-are-carried-out-by-formulas.md)); at its edges it keeps the same shape: inputs in, statuses and their detail out. Nothing in the contract assumes the extension runs inside the handspike process.

An extension is an npm package. Extensions live in the `extensions/` directory of this repository and are statically linked into handspike. A fleet turns each one on in its configuration.

Dynamic loading of extensions from outside this repository can be added later without changing the contract.

A fleet's own formulas are the exception to static linking. They live in the Fleet configuration, and the Hub bundles them and delivers them to Agents with each release ([ADR-0032](0032-operations-are-carried-out-by-formulas.md)).

## Considered options

- **Installable extensions from the first release.** It would freeze the contract before anything had used it, and add delivery, versioning, and trust of outside code to the first build.
- **Compiling integrations into the core.** It repeats the predecessor's mistake: every fleet carries every integration.

## Consequences

- The first-party integrations are written against the same contract an outside author would use, so the contract is exercised before it is opened.
- An extension that needs a secret declares it; see [ADR-0009](0009-the-hub-holds-secrets-and-extensions-declare-them.md).

## Changelog

- 2026-12-11: Superseded by [ADR-0047](0047-the-core-owns-primitives-lanes-and-composition-never-policy.md). The core gains no extension mechanism: a lane's adapters are added to handspike's repository, and what is specific to a fleet is a recipe in its Fleet configuration. The code this record describes behaves as it says until it is removed.
