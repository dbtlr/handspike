---
type: adr
title: "ADR-0015 - Grants set what a System may ask"
description: "A grant is a named ability declared at a scope. It decides which requests a System may send. A request acts only on the System that sent it, except under the grant to manage the Fleet configuration."
status: proposed
created: 2026-11-25
modified: 2026-11-25
---
# ADR-0015 - Grants set what a System may ask

## Context

The CLI on any paired System can send requests to the Hub ([ADR-0014](0014-the-cli-is-a-remote-control-for-the-hub.md)). Systems differ in how far they should be trusted. A development System runs agents that execute code from many sources, and it should not be able to change the rest of the fleet.

## Decision

A **grant** is a named ability that lets a System make one kind of request. A grant is declared in the Fleet configuration at a scope, like any other declaration ([ADR-0005](0005-tags-are-the-only-grouping.md)), so a tag can carry it. For example, Systems tagged for development can be granted the ability to create and add workspaces, and to publish a temporary proxy for a local development service.

A request acts only on the System that sent it. A System that may add a workspace adds it to itself, not to another System.

Managing the Fleet configuration is one specific grant. A System that holds it has the Fleet configuration workspace and may ask the Hub to plan and apply changes to it ([ADR-0002](0002-handspike-acts-only-on-upstream-configuration.md)). Those changes can reach the whole fleet, the grants included, so holding this grant is full control of the fleet. Few Systems hold it.

A System with no grant can still read its own state.

Grants decide what a System may ask. They do not decide when a person must confirm an action.

## Considered options

- **Every paired System may ask for anything.** One compromised development System could change the whole fleet.
- **Only the Hub may ask.** An agent could not add a workspace to the System it is working on.
- **A credential's reach expressed as the scopes it may edit.** A System free to declare anything at its own scope could declare a setting that names any secret, and the Hub would deliver it. Named abilities allow only the requests that were foreseen.

## Consequences

- A new kind of request needs a grant name before any System can send it.
- An extension that adds a request also names the grant that allows it ([ADR-0007](0007-extensions-are-packages-on-a-data-contract.md)).
- The Hub checks every request against the grants of the System that sent it.
