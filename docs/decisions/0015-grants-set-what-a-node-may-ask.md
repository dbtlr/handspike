---
type: adr
title: "ADR-0015 - Grants set what a Node may ask"
description: "A grant is a named ability declared at a scope. It decides which requests a Node may send. A request acts only on the Node that sent it, except under the grant to manage the Fleet configuration."
status: proposed
created: 2026-11-25
modified: 2026-12-18
---
# ADR-0015 - Grants set what a Node may ask

## Context

The CLI on any paired Node can send requests to the Hub ([ADR-0014](0014-the-cli-is-a-remote-control-for-the-hub.md)). Nodes differ in how far they should be trusted. A development Node runs harnesses that execute code from many sources, and it should not be able to change the rest of the fleet.

## Decision

A **grant** is a named ability that lets a Node make one kind of request. A grant is declared in the Fleet configuration at a scope, like any other declaration ([ADR-0005](0005-tags-are-the-only-grouping.md)), so a tag can carry it. For example, Nodes tagged for development can be granted the ability to create and add workspaces, and to publish a temporary proxy for a local development service.

A request acts only on the Node that sent it. A Node that may add a workspace adds it to itself, not to another Node.

Managing the Fleet configuration is one specific grant. A Node that holds it has the Fleet configuration workspace and may ask the Hub to plan and apply changes to it ([ADR-0002](0002-handspike-acts-only-on-upstream-configuration.md)). Those changes can reach the whole fleet, the grants included, so holding this grant is full control of the fleet. Few Nodes hold it.

A Node with no grant can still read its own state.

Grants decide what a Node may ask. They do not decide when a person must confirm an action.

## Considered options

- **Every paired Node may ask for anything.** One compromised development Node could change the whole fleet.
- **Only the Hub may ask.** An operator could not add a workspace to the Node it is working on.
- **A credential's reach expressed as the scopes it may edit.** A Node free to declare anything at its own scope could declare a setting that names any secret, and the Hub would deliver it. Named abilities allow only the requests that were foreseen.

## Consequences

- A new kind of request needs a grant name before any Node can send it.
- A change to handspike that adds a request also names the grant that allows it ([ADR-0047](0047-the-core-owns-primitives-lanes-and-composition-never-policy.md)).
- The Hub checks every request against the grants of the Node that sent it.

## Changelog

- 2026-12-08: Until scopes exist, a Node's grants are a list in its file under `fleet/hosts`, and `apply` is the only grant. A missing grant is answered 403 naming it. A request that changes nothing and answers only about the Node that sent it, such as its plan, its runs, or its state, needs no grant, so a new kind of request needs a grant name only when it changes something ([ADR-0046](0046-a-cli-request-acts-on-its-own-node-and-apply-pushes-the-plan-it-showed.md)).
- 2026-12-11: There are no extensions; a request is added by changing handspike, from [ADR-0047](0047-the-core-owns-primitives-lanes-and-composition-never-policy.md).
- 2026-12-17: Applying writes no Fleet configuration and no request asks the Hub to write it, so the grant to manage it lets a Node change nothing through the Hub. Whether another Node may change the Fleet configuration is left to a later decision, from [ADR-0057](0057-the-hub-applies-the-fleet-configuration-as-it-stands-and-logs-each-change.md).
- 2026-12-18: No request creates or adds a workspace. The operator bootstraps it and declares it in the Fleet configuration, from [ADR-0058](0058-the-operator-bootstraps-a-workspace-and-a-repeated-recipe-places-it.md). The workspace examples here no longer describe a planned request: the grant to create and add workspaces, a Node adding a workspace to itself, and losing that as the reason to reject "Only the Hub may ask".
