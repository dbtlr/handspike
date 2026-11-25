---
type: adr
title: "ADR-0033 - The Hub makes a machine a Node over SSH"
description: "Installing the Agent is the Hub's last direct action on a Satellite. The Hub reaches the machine with its bootstrap credential, sets up its own access and verifies it, installs the Agent with its credentials, and locks the machine down in attended steps. The Agent never manages access."
status: proposed
created: 2026-11-25
modified: 2026-11-25
---
# ADR-0033 - The Hub makes a machine a Node over SSH

## Context

A machine the fleet has just been given usually has SSH with a password or a provider's key, and nothing else: no Agent, no key for the Hub, no hardening. In `fleet`, bringing such a machine in was a sequence of commands an operator ran in order, each checked before the next: connect with the provider's credential, create accounts and install keys, verify the new keys, turn off password and root login, set a recovery password, join the tailnet, and close the public firewall. Getting the order wrong can lock everyone out.

## Decision

A machine with no Agent is a Satellite ([ADR-0016](0016-a-satellite-has-no-agent-and-the-hub-acts-on-it-directly.md)). Installing the Agent is the Hub's last direct action on it, and afterwards the machine is a Node. The Hub does every step over SSH, through formulas run by its SSH executor ([ADR-0032](0032-operations-are-carried-out-by-formulas.md)).

1. **Declare.** The machine is declared in the Fleet configuration with its identity, its operating system, its accounts, its known SSH host key, and a reference to the bootstrap credential, which the Hub holds as a secret ([ADR-0009](0009-the-hub-holds-secrets-and-extensions-declare-them.md)).
2. **First contact.** The Hub connects with the bootstrap credential. It pins the machine's host key only when it matches the declared one, and otherwise stops before changing anything.
3. **Access.** The Hub creates its own account and the declared administrator account, installs their keys, and sets their sudo rules. It then logs in again with its own key and checks the sudo rules before going further.
4. **Install the Agent.** Over its key, the Hub installs the Agent and pairs it ([ADR-0010](0010-the-hub-pairs-an-agent-over-ssh.md)), and starts its service. The Agent's first report makes the machine a Node.
5. **Lock down.** Turning off password and root login, setting a recovery password, joining the tailnet, and closing the firewall are attended operations ([ADR-0004](0004-operations-are-routine-unless-marked-attended.md)). Each is verified before the next, and some need a person to confirm a check the Hub cannot make from inside the machine, such as reaching the provider's console.

**The Agent never manages access.** SSH keys, accounts, sudo rules, and the firewall belong to the Hub, which changes them over SSH and confirms it can still log in before it commits a change. No built-in formula that an Agent runs touches them.

**The Hub logs in through its own account.** The Agent runs as a service of the account it manages, and that account cannot write the Hub's account, so an Agent cannot remove the Hub's way back in.

## Considered options

- **The Agent pairs itself and authorizes the Hub's key.** The Agent would then hold the means to remove that key, and with it the Hub's only way back into a Node the Agent has broken.
- **A person installs the Agent with a pairing code, as Heimdall's Collectors do.** It works on a machine the Hub cannot yet reach, and it leaves the access steps before it to be done by hand.
- **Locking the machine down before the Agent goes in.** A Node would then always be hardened, but the lockdown steps would have no Agent reporting on them, and a failed lockdown would leave a machine handspike knows nothing about.

## Consequences

- The case designed for is a machine with SSH and no key for the Hub yet. A machine with no SSH at all needs a person first.
- Every machine has one more account: the Hub's.
- The Hub's SSH key is the most sensitive secret in the fleet, as it already was ([ADR-0001](0001-one-hub-and-an-agent-on-every-node.md)).
- Accounts beyond the Hub's and the administrator's, such as an unprivileged account for coding harnesses, are configuration of the Node, not part of making it one.
