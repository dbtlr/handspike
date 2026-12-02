---
type: adr
title: "ADR-0033 - The Hub makes a machine a Node over SSH, and the Agent has the least privilege that works"
description: "A Satellite becomes a Node when the Agent the Hub installs on it first reports. The Hub reaches the machine with its bootstrap credential, sets up its own access and verifies it, installs the Agent with its credentials, and locks the machine down in attended operations. The Agent is never given unrestricted root: it has declared, limited sudo rules, and a person authorizes anything beyond them."
status: proposed
created: 2026-11-25
modified: 2026-12-02
---
# ADR-0033 - The Hub makes a machine a Node over SSH, and the Agent has the least privilege that works

## Context

A machine the fleet has just been given usually has SSH with a password or a provider's key, and nothing else: no Agent, no key for the Hub, no hardening. In `fleet`, bringing such a machine in was a sequence of commands an operator ran in order, each checked before the next: connect with the provider's credential, create accounts and install keys, verify the new keys, turn off password and root login, set a recovery password, join the tailnet, and close the public firewall. Getting the order wrong can lock everyone out.

Once a machine is managed, its Agent needs enough privilege to be useful, such as installing packages, and an Agent with unrestricted root could remove every way back in.

## Decision

A machine with no Agent is a Satellite ([ADR-0016](0016-a-satellite-has-no-agent-and-the-hub-acts-on-it-directly.md)). The Hub makes it a Node over SSH, through formulas run by its SSH executor ([ADR-0032](0032-operations-are-carried-out-by-formulas.md)), in this order. The Hub's own machine is made a Node the same way, with the Hub reaching it over SSH at its own identity.

1. **Declare.** The machine is declared in the Fleet configuration with its identity, its operating system, its accounts, its known SSH host key, and a reference to the bootstrap credential, which the Hub holds as a secret ([ADR-0009](0009-the-hub-holds-secrets-and-extensions-declare-them.md)).
2. **First contact.** The Hub connects with the bootstrap credential. It pins the machine's host key only when it matches the declared one, and otherwise stops before changing anything.
3. **Access.** The Hub creates its own account and the declared accounts, installs their keys, and sets their sudo rules. It then logs in again with its own key and checks the sudo rules before going further. The machine must be reachable at its identity, and able to reach the Hub, before the Agent is installed; where the identity is a tailnet, joining it is part of this step.
4. **Install the Agent.** Over its key, the Hub installs the Agent as a per-user service of the account it manages, pairs it ([ADR-0010](0010-the-hub-pairs-an-agent-over-ssh.md)), and starts it. The Agent serves its API only at the Node's identity. The Agent's first report makes the machine a Node.
5. **Lock down.** Turning off password and root login, setting a recovery password, and closing the public firewall are attended operations ([ADR-0004](0004-operations-are-routine-unless-marked-attended.md)), each a barrier ([ADR-0031](0031-the-hub-plans-and-pushes-runs-of-operations.md)) verified before the next. Some need a person to confirm a check the Hub cannot make from inside the machine, such as reaching the provider's console. Lockdown runs through the Hub's SSH executor, even though the machine is already a Node by then, and this overrides the Agent's rules for these operations. Lockdown lasts until every lockdown operation has completed, and the Hub records per Node when it has; an unfinished lockdown operation that the Hub plans again stays with the Hub. After lockdown, a change to the firewall or the tailnet is an ordinary operation routed by the rules below.

**The Agent has the least privilege that lets it be effective.** It acts as the account it manages. It is never given unrestricted root. Its privilege beyond that account is a set of sudo rules declared in the Fleet configuration, like any other declaration ([ADR-0005](0005-tags-are-the-only-grouping.md)). Handspike supplies default rules that an operator can narrow or widen, such as managing packages, system services and scheduled jobs, reading system logs, setting firewall rules, and managing the tailnet. No absolute line is drawn here, beyond these:

- The rules are the least that let the Agent be effective on that Node.
- An operation that needs more than the rules allow is attended: it waits until a person authorizes it by supplying the sudo password through a secure channel, as a person does for a harness working on their own machine. The Agent then carries it out with that authorization, for that operation only.
- SSH access, meaning accounts, their keys, their sudo rules, and the SSH service, is outside every Agent's rules, whatever an operator widens. The Hub changes it over SSH and confirms it can still log in, and still use sudo, before it commits a change ([ADR-0010](0010-the-hub-pairs-an-agent-over-ssh.md)).
- The Agent may change the tailnet and the firewall within its rules, and both are attended barriers: after each change the Hub logs in again over SSH and makes an authenticated call to the Agent's API at the Node's identity, the path it delivers runs on. The barrier clears only when both succeed, and the run stops if either fails. A person then restores access through the provider's console or another route outside the fleet, using the recovery password set at lockdown.
- By default the Agent does not reach into an administrator's account. A fleet whose people work as administrators, as on a laptop, can grant it that account, and that account's sudo then still asks for the person's password.

Each formula states the privilege it needs, and the planner gives each operation to the executor that holds it: the Agent within its rules, the Agent with a person's authorization beyond them, and the Hub over SSH for SSH access, for a machine it is making a Node through its lockdown, and for a Satellite.

## Considered options

- **The Agent pairs itself and authorizes the Hub's key.** The Agent would then hold the means to remove that key, and with it the Hub's only way back into a Node the Agent has broken.
- **A person installs the Agent with a pairing code, as Heimdall's Collectors do.** It works on a machine the Hub cannot yet reach, and it leaves the access steps before it to be done by hand.
- **An Agent with no sudo at all, the Hub doing every privileged change over SSH.** It is the strongest boundary, and it makes the Hub the only way to install a package on a Node.
- **An Agent with unrestricted root.** It is the simplest to build, and any formula it runs, a fleet's own included, could lock everyone out.
- **An exact privilege boundary written into handspike.** Fleets differ: a laptop's owner wants their harness to manage their apps, and a server's owner may not. A fixed boundary would be wrong for one of them.

## Consequences

- The case designed for is a machine with SSH and no key for the Hub yet. A machine with no SSH at all needs a person first.
- Every machine has one more account: the Hub's.
- The Hub's SSH key is the most sensitive secret in the fleet, as it already was ([ADR-0001](0001-one-hub-and-an-agent-on-every-node.md)).
- How a person supplies a sudo password through a secure channel is designed when it is built.
- The rules guard against mistakes, not against a formula written to escape them: installing a package or a system service can run code as root. A fleet's own formulas are released configuration, reviewed in a plan like any other change ([ADR-0002](0002-handspike-acts-only-on-upstream-configuration.md)).
- The CLI's credential sits in the account the Agent acts as, so anything the Agent runs can send that Node's requests to the Hub, within the Node's grants ([ADR-0015](0015-grants-set-what-a-node-may-ask.md)). This follows from the Agent acting as the account it manages, where an operator's own tools already hold the same reach. A Node that holds the grant to manage the Fleet configuration should be one where that reach is acceptable.
- Accounts beyond the Hub's and the declared ones, such as an unprivileged account for coding harnesses, are configuration of the Node, not part of making it one.
- Installing the Agent over the Hub's key, as in step 4 but without pairing, is also how the Hub brings an Agent to its version when the Agent's update call fails ([ADR-0040](0040-the-hub-brings-every-agent-and-cli-to-its-version.md)).

## Changelog

- 2026-11-30: The install part of step 4, without pairing, also serves as the second way to bring an Agent to the Hub's version, from [ADR-0040](0040-the-hub-brings-every-agent-and-cli-to-its-version.md).
- 2026-11-30: On macOS, the per-user service of step 4 is a LaunchDaemon that runs as the managed account, so it starts at boot with nobody logged in. Installing, uninstalling, starting, stopping, and restarting it need root, which the Hub uses over its key for those alone; the Agent itself never runs as root. Installed without root, on macOS it falls back to a launchd agent in the account's login session, which starts at login and stops at logout, and the install says so. On Linux it is a systemd user unit of the account, kept running after logout by lingering. Set when the Agent service was built.
- 2026-12-02: The Hub's SSH executor runs the Agent binary's `executor` command on the machine, as root among other accounts, for steps 2 to 5 ([ADR-0045](0045-the-hubs-ssh-executor-runs-the-local-executor-on-the-far-machine.md)). That command is a helper the Hub runs from its own checked build, not the Agent, which still never runs as root. A check that the Hub can still log in opens a new connection with a new login. The bootstrap credential is a password or a private key file; with a key, the bootstrap account gives root only where its sudo asks for no password.
- 2026-12-02: Adoption, the Hub's `node adopt` command, carries out steps 2 to 4 as one run the Hub carries out itself ([ADR-0044](0044-the-hub-pushes-a-run-in-one-call-and-the-agent-logs-each-status.md)), with these rules as built:
  - **Declare.** Until the Fleet configuration declares machines and the Hub holds secrets, the command reads one machine from a declaration file, with the bootstrap password in plain text. This file replaces step 1 only until that work lands.
  - **The Hub's access.** The Hub's account is `handspike`. Its home is owned by it and has mode 0700, so no other account can write its `~/.ssh`. Its key pair is ed25519, generated on the Hub, and its private key never leaves the Hub. The Hub's account has one sudoers file, checked with `visudo` before it is put in place, that lets it run every command without a password, since the SSH executor needs `/bin/sh` as root ([ADR-0045](0045-the-hubs-ssh-executor-runs-the-local-executor-on-the-far-machine.md)). The check is a barrier: a new login with the Hub's key, and `sudo -n` through it. Every later operation goes through that login, not the bootstrap one.
  - **Declared accounts.** Adoption creates none. The account the Agent manages must already exist, and other accounts and people's keys are left to the work on declared accounts.
  - **The Agent's privilege.** Adoption gives the Agent's account no sudo rules until handspike supplies the default ones. Before it installs the Agent, a barrier checks that the account's sudo asks for a password. When `sudo -n true` succeeds for that account, adoption stops and names why, because the Agent would hold unrestricted root.
  - **Installing the Agent.** The Agent's binary is the Hub's build, placed at `~/.local/bin/handspike-agent` of the account it manages, where the update call can replace it ([ADR-0040](0040-the-hub-brings-every-agent-and-cli-to-its-version.md)). Root never runs that copy, which the account can change. On macOS, root installs the LaunchDaemon by running the Hub's checked copy of its build ([ADR-0045](0045-the-hubs-ssh-executor-runs-the-local-executor-on-the-far-machine.md)), which names the account's copy as the program the daemon runs. On Linux, root turns on lingering for the account, and the account installs its own systemd user unit. The Agent listens at the declared address, and the Hub pairs the Node with that address as the Agent's address.
  - **The Node.** The Hub records the route it reaches the machine by: the address, the port, and its own account. The command waits for the Agent's first report.
  - **Not yet built.** Adoption does not join a tailnet, so the declared address must already reach the machine and the machine must already reach the Hub. Lockdown (step 5) is not built either.
