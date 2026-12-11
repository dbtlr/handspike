---
type: adr
title: "ADR-0045 - The Hub's SSH executor runs the local executor on the far machine"
description: "Over SSH, the Hub carries out every executor method by running the Agent's own executor code on the far machine. It runs it from the Hub's own build, checked byte for byte before it starts, and as the account the privilege its operation needs selects. OpenSSH is the transport, configured only by the Hub. The host keys pinned at first contact are the only ones it trusts, and the bootstrap password is never written to a file or put in a command's arguments or environment."
status: proposed
created: 2026-12-02
modified: 2026-12-11
---
# ADR-0045 - The Hub's SSH executor runs the local executor on the far machine

## Context

A formula runs through the executor it is handed ([ADR-0032](0032-operations-are-carried-out-by-formulas.md)). The Agent hands it a local executor. The Hub hands it one that works over SSH when it makes a machine a Node, when it changes SSH access, and for lockdown ([ADR-0033](0033-the-hub-makes-a-machine-a-node-over-ssh.md)).

The executor contract is exact. Every path goes through one text rule ([ADR-0034](0034-an-executor-checks-every-path-as-text.md)). A listing must keep a name that holds a newline. A physical path is spelled as the far machine's filesystem spells it. A move refuses to cross folders, and it tells whether two paths are one entry by asking the filesystem. The local executor meets this contract with Node.js's file functions, and a suite of contract tests holds it to it. The far machine runs Linux or macOS, whose command-line tools differ in options and output.

An executor acts as one account. The Hub logs in as the account the machine's declaration names: its own account under the server pattern ([ADR-0033](0033-the-hub-makes-a-machine-a-node-over-ssh.md)), or the Node's one account ([ADR-0047](0047-the-core-owns-primitives-lanes-and-composition-never-policy.md)). It must act as the account a formula manages, and as root for SSH access, sudo rules, and the Agent's macOS service. Before its own account exists, it can only log in as the account the bootstrap credential opens.

## Decision

**The far machine runs the local executor's code.** The Agent binary has an `executor` command that serves the local executor's methods over its standard input and output. The Hub's SSH executor starts that command on the far machine over SSH and passes each method call to it. No method is translated into shell commands, and no file is reached through SFTP. The far machine has one implementation of the contract, the one the Agent uses, and the contract tests run against the SSH executor as they run against the local one. The command is a helper the Hub runs. It is not the Agent, which is the service ([ADR-0033](0033-the-hub-makes-a-machine-a-node-over-ssh.md)).

**The build is the Hub's own, checked before it runs.** The Hub runs only an Agent build of its own version ([ADR-0040](0040-the-hub-brings-every-agent-and-cli-to-its-version.md)), for the far machine's build target as [ADR-0041](0041-the-update-call-answers-at-once-and-a-step-succeeds-on-a-report-naming-its-attempt.md) names targets. It reads the target, with the machine's C library and CPU level, after the host key check. When the Hub has no build for that target, it refuses the machine. Before each start of the command, the Hub checks that the copy on the far machine has the SHA-256 of its build, and installs its build when the copy is missing, differs, or is not runnable by every account. Installing the Agent later in adoption is a separate step: the Agent never runs from this copy.

**Only root changes the program the Hub runs.** The installed copy, the folder that holds it, and every folder above that one are owned by root, and no other account can write to any of them. The build reaches root on the standard input of the install, after any password line, so it never sits in a file another account could swap. Root writes it to a file of its own in the root-only folder, checks that file's SHA-256 against the build, and only then gives it mode 0755 and renames it into place, so nothing but the build is ever published. The install runs `/bin/sh` by its path, with a fixed `PATH`, and the sudo check runs `/bin/sh -c :` by its path, so the login account's `PATH` picks none of the programs root runs for them; `sudo` itself is found on that account's `PATH`, which the Hub trusts, as the consequences below state. The byte check runs again after the copy is in place and before every start. An account the Hub acts as, such as the Agent's, therefore cannot change a program that the Hub later runs as root.

**One executor acts as one account, chosen for its operation.** The SSH executor runs the command as the login account, as another account through `sudo -u`, or as root through `sudo`, and it reports that account's home. The privilege the operation needs, which is discovered or declared and never fixed by its formula, decides which account its executor acts as ([ADR-0032](0032-operations-are-carried-out-by-formulas.md)). That is usually the account whose state the formula manages. A formula that runs as root to manage another account's state, such as that account's authorized keys, is given that account's home as an input. It does not resolve a `~/` path, which would resolve against root's home. Under the server pattern, before the Hub's account exists, root comes from the bootstrap account's sudo. Once access is set up, the Hub's account uses its own sudo rules, which ask for no password.

**Before the build is in place,** the Hub runs only a few fixed programs through the login account's shell: one that reads the build target, one that reads the installed copy's SHA-256, and the install. To learn how it acts as another account, it also runs `/bin/sh -c :` through `sudo -n`, and through `sudo -S` with the password line when that fails. Each argument is quoted for a POSIX shell, so it reaches the program as written, as the Executor contract allows when a shell stands between ([ADR-0017](0017-handspike-drives-native-tools.md)). A login account whose shell is not POSIX-compatible is not supported.

**OpenSSH is the transport, and only the Hub configures it.** The Hub runs the system's `ssh`. It reads no SSH configuration file, agent, or known-hosts file that the Hub did not write. It offers only the credential given for the login: the bootstrap credential, which is a password or a private key file, or the Hub's own key. One connection serves every executor opened through it. A check that the Hub can still log in, as [ADR-0033](0033-the-hub-makes-a-machine-a-node-over-ssh.md) requires after an access change, opens a new connection with a new login, while the connection that made the change stays open.

**Host keys are pinned at first contact and kept.** The Hub keeps one known-hosts file of its own, which lasts beyond a connection. At its first contact with a machine, when the file holds no key for the machine's identity, the Hub checks the machine against its declared host keys alone, and writes them into the file only once that check passes. A first contact that fails the check leaves no pin and changes nothing, so a corrected declaration can try again ([ADR-0033](0033-the-hub-makes-a-machine-a-node-over-ssh.md)). From then on the Hub trusts only the keys pinned there. A declaration whose keys differ from the pin stops the connection, and a pin changes only through a separate action. OpenSSH refuses any key that is not pinned, before any credential is sent and before any program runs. The Hub never adds a key that it was not given.

**The bootstrap password stays in the Hub's memory.** It reaches `ssh` through an askpass program that reads it from the Hub's running process, and it reaches `sudo` on its standard input, ahead of the protocol. It is never written to a file on either machine, and it never appears in a command's arguments or environment. The command never echoes or records a line that it cannot read as a message. A key file given as the bootstrap credential stays on the Hub, and so does the Hub's own private key. A key login gives root only where the account's sudo asks for no password.

**Cancelling ends programs; a lost connection fails calls.** Each call is answered once. Closing a connection, or cancelling it through its signal, ends the command's input. The command then ends the programs it started and answers each pending call as the Executor contract requires: a cancelled run resolves with the exit code its program ends with. A call still pending when the command's output ends rejects, as it does when the connection is lost.

## Considered options

- **Shell commands for each method,** such as `stat`, `find`, and `mv`. Nothing needs to be uploaded first. The commands differ between GNU and BSD, and meeting the contract's rules on newlines, real spellings, and moves would mean a second implementation for each operating system.
- **SFTP, through OpenSSH's `sftp` or a JavaScript library.** It acts only as the login account, so acting as another account would still need sudo. A library would replace a native tool ([ADR-0017](0017-handspike-drives-native-tools.md)), and SFTP has no way to run a program.
- **A script that runs on the far machine's own Node.js or Bun.** Neither is installed on a fresh machine.
- **Trusting the declared keys afresh on each connection.** A change to a declaration would then replace a pin silently.

## Consequences

- The far machine must be able to run an Agent build, as every Node can. An appliance Satellite that cannot, and a hosted platform, which has no machine, need another way for the Hub to act on them ([ADR-0016](0016-a-satellite-has-no-agent-and-the-hub-acts-on-it-directly.md)).
- The first executor opened on a machine at a new version sends a whole Agent build to root, and every start reads the installed copy's bytes once.
- Before the Hub's own account exists, the Hub trusts the bootstrap account's own environment, its login shell and the files it reads at login, as that machine's administrator does: a process that can change them can already capture what the account types, its sudo password included.
- The contract tests cover both executors, so a change to the local executor reaches the SSH executor with no second change.
- A probe that reads files through the executor works over SSH as well, which is what capture through the executor needs.
- Changing a pinned host key, as after a machine is rebuilt, is an action of its own, built when it is first needed.

## Changelog

- 2026-12-02: A machine's identity here is the name or address `ssh` reaches it at, with the port: the Hub's known-hosts file keeps the pinned keys under them. Adoption ([ADR-0033](0033-the-hub-makes-a-machine-a-node-over-ssh.md)) declares that address for a Node and records it as the Node's SSH route, and refuses to adopt the Node again at another address or port, so a changed declaration never reaches a machine with no pin. Changing a Node's route, like changing a pinned key, is an action of its own.
- 2026-12-11: The Hub logs in as the account the declaration names, its own only under the server pattern, and the account an executor acts as follows the privilege an operation needs, discovered or declared, not its formula, from [ADR-0047](0047-the-core-owns-primitives-lanes-and-composition-never-policy.md).
