---
type: adr
title: "ADR-0010 - The Hub pairs an Agent over SSH, and keeps SSH trust to itself"
description: "Operator-approved pairing needs no SSH. The Hub alone manages SSH trust, pins host keys and distributes additional accounts’ device public keys over operator-provided SSH."
status: proposed
created: 2026-11-24
modified: 2026-12-17
---
# ADR-0010 - The Hub pairs an Agent over SSH, and keeps SSH trust to itself

## Current scope

[Operator-approved pairing](0053-an-operator-approves-an-agents-pairing-request.md)
supersedes the original SSH pairing sequence below. Pairing never needs
SSH. A Hub with an operator-provided route can manage additional SSH
access separately through the [server access recipe](../server-access.md).
Only the Hub handles that recipe. No Agent receives an access operation.

## Context

An Agent must prove which Node it is before the Hub gives it work and secrets, and the Hub calls the Agent's API to push work to it ([ADR-0001](0001-one-hub-and-an-agent-on-every-node.md)), so each side must be able to authenticate the other. The Hub must also be able to reach each Node over SSH, including to repair one whose Agent is broken. In `fleet`, SSH trust was assembled by hand: one key per controlling machine, destination, and account, with each public half committed, beside a hand-written alias file and a pinned known-hosts file.

## Decision

**Pairing** is the exchange that gives a Node's programs their credentials. The Hub runs it over SSH as part of installing the Agent ([ADR-0033](0033-the-hub-makes-a-machine-a-node-over-ssh.md)). The Hub generates three credentials and writes each where it is used:

| Credential | Held by | Lets it |
|---|---|---|
| The Agent's | The Agent | Report to the Hub's API |
| The Hub's, for this Agent | The Hub | Call the Agent over its Agent connection |
| The CLI's | The managed account on the Node | Send requests to the Hub's API, carrying the Node's identity ([ADR-0014](0014-the-cli-is-a-remote-control-for-the-hub.md)) |

The side that checks a credential stores only what it needs to check it, never the credential itself. The Hub can revoke a Node, which ends all three.

**The Hub alone manages SSH trust.** An Agent has no part in it ([ADR-0033](0033-the-hub-makes-a-machine-a-node-over-ssh.md)).

- The Hub has one key pair, authorized for the account it logs in as on each Node: its own account under the server pattern ([ADR-0033](0033-the-hub-makes-a-machine-a-node-over-ssh.md)), or the Node's one account ([ADR-0047](0047-the-core-owns-primitives-lanes-and-composition-never-policy.md)). A private key is generated on the machine that uses it and never travels.
- The Hub pins each Node's host key when it first connects, against the key declared for the machine, and writes its own SSH aliases and known-hosts file.
- Rotating the Hub's key is done by the Hub over SSH: it authorizes the new key, logs in with it, and only then removes the old one. Like every change to access, it is attended ([ADR-0004](0004-operations-are-routine-unless-marked-attended.md)).
- The same mechanism manages a person's access. A Node such as a laptop has its public key installed on the Nodes it should reach and receives SSH aliases for them. A device that is not a Node is a public key declared in the Fleet configuration.

## Considered options

- **The Agent redeems a pairing token and authorizes the Hub's key for its account.** It needs no SSH before pairing, and it gives the Agent the means to remove the key the Hub would use to repair it.
- **The Hub as an SSH certificate authority issuing short-lived certificates.** It removes authorized-key files, and it changes how every account on every Node logs in, which neither fleet needs.
- **Keys declared and distributed by hand.** It works, and it grows with every Node and account.

## Consequences

- Pairing needs the Hub to reach the machine over SSH first, with whatever credential it starts with.
- Each Node holds the Agent's and the CLI's credentials, and the Hub holds one credential per Agent.
- What a paired Node may ask of the Hub is set by grants ([ADR-0015](0015-grants-set-what-a-node-may-ask.md)).

## Changelog

- 2026-12-01: [ADR-0042](0042-bearer-credentials-and-the-hub-pairs-and-revokes-a-node.md) settles what the three credentials are, how each side checks them, how pairing hands them over in a bundle through standard input, and what revocation ends. Revocation ends the three credentials and leaves SSH trust in place, so the Hub can still reach a revoked Node.
- 2026-12-11: The Hub's key is authorized for the account it logs in as, which is its own account only under the server pattern, from [ADR-0047](0047-the-core-owns-primitives-lanes-and-composition-never-policy.md).
- 2026-12-12: On a Node that is one account, the Hub's key is one line among that account's authorized keys: adoption adds it after the account's own keys, which it leaves as they are, and checks a new login with it before it goes on. The Hub's own account under the server pattern still holds its authorized keys whole.
- 2026-12-14: [ADR-0053](0053-an-operator-approves-an-agents-pairing-request.md) changes who makes the credentials and how they reach the Node. The Agent makes its own credential and the CLI's, and sends the Hub only their hashes in a pairing request, which an operator approves on the Hub with the pairing code the Agent shows. The Hub makes only its own credential. No credential travels over SSH or in a bundle, and `node pair` and the pairing bundle are removed. SSH trust stays the Hub's alone.
- 2026-12-14: The Hub uses its credential for an Agent to call it over the Agent connection, not at an API the Agent serves ([ADR-0054](0054-the-hub-calls-an-agent-only-over-the-agent-connection.md)).
- 2026-12-17: Each connecting device holds a distinct private key. The Hub distributes only public keys to additional accounts, preserving other keys and restrictions by default. An explicit revocation removes all lines for the selected key across the chosen servers. An exact list removes unlisted identities. Each Node reports its own outcome. The Hub pins an operator-provided SSH route only on approval, separately from the route adoption grants for automatic reinstall. Both honor existing pins. The operator supplies the Hub's private identity file at invocation. The access route stores neither that file nor its path.
