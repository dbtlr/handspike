---
type: adr
title: "ADR-0010 - Pairing establishes trust, including SSH"
description: "An Agent joins a fleet by redeeming a pairing token from the Hub. The same exchange sets up SSH trust in both directions."
status: proposed
created: 2026-11-24
modified: 2026-11-24
---
# ADR-0010 - Pairing establishes trust, including SSH

## Context

An Agent must prove which Node it is before the Hub gives it configuration and secrets. The Hub must also be able to reach each Node over SSH ([ADR-0001](0001-one-hub-and-an-agent-on-every-node.md)). In `fleet`, SSH trust was assembled by hand: one key per controlling machine, destination, and account, with each public half committed, beside a hand-written alias file and a pinned known-hosts file.

## Decision

An Agent joins a fleet by **pairing**. Installing the Agent puts it in pairing mode with the Hub's address and a pairing token the Hub generated. The Agent redeems the token and stores a private credential. The Hub can revoke an Agent.

The CLI on a Node is paired the same way. Every request it sends carries the identity of the Node it was sent from ([ADR-0014](0014-the-cli-is-a-remote-control-for-the-hub.md)).

Pairing also exchanges SSH trust in both directions. A private key is generated on the Node that uses it and never travels.

- The Hub has one key pair. At pairing an Agent authorizes the Hub's public key for its account.
- At pairing the Agent reports the Node's host key, and the Hub pins it. The Hub writes its own SSH aliases and known-hosts file from what Agents report.
- Rotating the Hub's key is a routine operation: Agents swap the authorized key at their next check-in.
- The same mechanism manages a person's access. A paired Node, such as a laptop, has its public key installed on the Nodes it should reach and receives SSH aliases for them. A device that is not a Node is a public key declared in the Fleet configuration.

## Considered options

- **The Hub as an SSH certificate authority issuing short-lived certificates.** It removes authorized-key files, and it needs root on every Node to configure.
- **Keys declared and distributed by hand.** It works, and it grows with every Node and account.

## Consequences

- First contact with a Node happens before pairing and uses whatever credentials that Node starts with.
- What a paired Node may ask of the Hub is set by grants ([ADR-0015](0015-grants-set-what-a-node-may-ask.md)).
