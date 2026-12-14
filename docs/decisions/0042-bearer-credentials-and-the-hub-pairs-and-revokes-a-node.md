---
type: adr
title: "ADR-0042 - The Hub, the Agent, and the CLI present bearer credentials, and the Hub pairs and revokes a Node"
description: "Each call between the Hub and an Agent, and each request from a CLI to the Hub, carries a bearer credential of a named kind, which the receiver checks by its SHA-256 hash after the version check. The Hub pairs a Node by making its three credentials and handing the Node its part in one bundle, and revokes a Node by ending them, without touching SSH trust, and leaves a revoked Node out of its work. Every refusal is one fixed 401 answer. The Agent's status call confirms that it accepts the Hub's credential."
status: superseded
superseded_by: ADR-0053
created: 2026-12-01
modified: 2026-12-14
---

# ADR-0042 - The Hub, the Agent, and the CLI present bearer credentials, and the Hub pairs and revokes a Node

## Context

[ADR-0010](0010-the-hub-pairs-an-agent-over-ssh.md) has the Hub make three credentials when it pairs a Node: the Agent's, to report to the Hub; the Hub's, to call that Agent; and the CLI's, for the managed account to send requests to the Hub. The side that checks a credential keeps only what it needs to check it, and the Hub can revoke a Node. It leaves open what a credential is, how a receiver checks it, how it reaches the Node, and what a refusal looks like.

Two records left questions here. [ADR-0040](0040-the-hub-brings-every-agent-and-cli-to-its-version.md) has an Agent accept the update call from a Hub at any version, so an Agent must keep accepting the credential form an earlier Hub presents. [ADR-0041](0041-the-update-call-answers-at-once-and-a-step-succeeds-on-a-report-naming-its-attempt.md) lets an update step succeed only once the Hub has confirmed the Agent accepts its credential, which a report cannot show, since a report proves only that the Agent reaches the Hub.

The Hub and the Agent serve plain HTTP on the tailnet ([ADR-0033](0033-the-hub-makes-a-machine-a-node-over-ssh.md)), which encrypts and authenticates each peer's traffic, so a credential travels inside the tailnet's encryption.

## Decision

**Three credentials, each of one kind.** A credential is a bearer token: a prefix naming its kind, followed by 32 random bytes written in base64url without padding, 43 characters.

| Kind | Prefix | Presented by | To | Checked on |
|---|---|---|---|---|
| Agent | `hs_agent_` | The Agent | The Hub | The Hub |
| Hub | `hs_hub_` | The Hub | That Node's Agent | The Agent |
| CLI | `hs_cli_` | The CLI on the Node, as the managed account | The Hub | The Hub |

The prefix makes a credential recognizable to a secret scanner and lets a receiver refuse a credential of the wrong kind without looking it up. Each credential belongs to one Node.

**Every call and request presents its credential in the `Authorization` header** as `Bearer <credential>`. The receiver checks the `Handspike-Version` header first, answering 426 as [ADR-0040](0040-the-hub-brings-every-agent-and-cli-to-its-version.md) says, and then the credential. Health is outside both checks. Every other path under `/api/v1`, the update call included, requires a credential.

**The receiver checks a credential by its hash.** The side that checks a credential keeps its SHA-256 hash and never the credential. The Hub looks a presented credential up by its hash, which finds the Node and the kind. The Agent compares the hash of a presented credential with the one it keeps in constant time. A 256-bit random token needs no salt or slow hash: nothing about it can be guessed, and its SHA-256 reveals nothing.

The Hub accepts a credential only when its kind matches the program the `Handspike-Version` header names: an Agent credential from `agent`, a CLI credential from `cli`. The Agent accepts only the Hub credential of its own Node, from `hub`. Once accepted, the call or request carries the Node it came from, and the Hub checks a request against that Node's grants ([ADR-0015](0015-grants-set-what-a-node-may-ask.md)).

**Every refusal is the same answer.** A missing, malformed, unknown, revoked, or wrong-kind credential is answered HTTP 401 with the header `WWW-Authenticate: Bearer` and the body `{"code":"unauthenticated"}`. The answer does not say which check failed. There is no rate limit: a limit protects a secret that can be guessed, such as a short pairing code, and a 256-bit token cannot be guessed, while a cap on failures would let any peer on the tailnet shut the fleet out by sending bad credentials.

**A credential is never written where it can leak.** No credential appears in a log, an error message, a command's arguments, or the answer to any call or request. A message about a malformed credential or bundle names the field, never its value.

**The Hub keeps its own credential for each Agent.** It presents the Hub credential, so it keeps it, and reads it through one interface, so that moving it into the encrypted store of [ADR-0009](0009-the-hub-holds-secrets-and-extensions-declare-them.md) changes only that interface. Until that store exists, the Hub keeps it in its database, in plain form.

**The Hub pairs a Node.** Pairing makes all three credentials at once, in one transaction on the Hub's database:

1. The Hub records the machine under the identity it has as a Node ([ADR-0001](0001-one-hub-and-an-agent-on-every-node.md)), keeps the hashes of the Agent and CLI credentials, and keeps the Hub credential.
2. It hands the Node its part in one **pairing bundle**: a JSON object naming the Node's identity, the Hub's origin, the Agent credential, the CLI credential, and the SHA-256 hash of the Hub credential. The Hub credential itself never leaves the Hub. The Hub's origin is the scheme, host, and port at which the Agent and the CLI reach the Hub's API. The bundle travels only through standard output and standard input, never as an argument, so it never shows in a process list.
3. The Agent's pairing command reads the bundle from standard input, as the managed account, while the Agent is stopped. It writes the Agent's credential store: the Node, the Hub's origin, the Agent credential, and the hash of the Hub credential. It writes the CLI's credential file, mode 0600, in the managed account's state folder: the Node, the Hub's origin, and the CLI credential.

Pairing runs the Agent binary at the Hub's own version. When the Node's Agent is at another version, the Hub installs its own version first, as step 2 of [ADR-0040](0040-the-hub-brings-every-agent-and-cli-to-its-version.md) does, so the bundle passes between two programs at one version.

Pairing a Node that is already paired, or that was revoked, replaces all three credentials. The Hub refuses the earlier Agent and CLI credentials at once, and no longer holds the earlier Hub credential to present. The Agent reads its credential store only when it starts, so a running Agent keeps accepting the earlier Hub credential until it starts again with the new store. An Agent whose store holds no Hub credential refuses every call but health.

Until a request carries them ([ADR-0014](0014-the-cli-is-a-remote-control-for-the-hub.md)), pairing and revocation are commands of the Hub's own command line, run on the Hub's machine. They manage whom the Hub service trusts, as its other commands manage the service. Making a machine a Node runs pairing over SSH ([ADR-0033](0033-the-hub-makes-a-machine-a-node-over-ssh.md) step 4): the Hub makes the bundle and pipes it to the Agent's pairing command.

**A credential goes only to the Hub that issued it.** The Agent and the CLI send their credential only to the origin their pairing bundle named. Moving the Hub to another origin means pairing every Node again.

**The Hub revokes a Node on the Hub alone.** Revoking a Node ends its three credentials: the Hub deletes the hashes of its Agent and CLI credentials, so it refuses them from then on, and deletes the Hub credential for that Agent, so it can no longer call the Agent. The Agent keeps the hash it holds, which the Hub can no longer present. Revocation keeps the Node's recorded state and history, and takes effect at once, without a restart.

Revocation never touches SSH trust ([ADR-0010](0010-the-hub-pairs-an-agent-over-ssh.md)). The Hub's key, its account on the Node, and the Node's pinned host key stay, so the Hub can still reach a revoked Node over SSH to repair it, pair it again, or decommission it.

**A revoked Node is left out of the Hub's work** until it is paired again. The Hub starts no step that brings it to the Hub's version ([ADR-0040](0040-the-hub-brings-every-agent-and-cli-to-its-version.md)), and plans and pushes no run to it ([ADR-0031](0031-the-hub-plans-and-pushes-runs-of-operations.md)). Pairing it again brings it to the Hub's version first, as above. An operator who reaches it over SSH to repair or decommission it does so as an attended action, not as a run.

**The status call.** The Hub and the Agent each serve `GET /api/v1/status` behind the version check and the credential check. It answers who the receiver is, and for the Hub who the caller is. It is not the operation statuses an Agent reports ([ADR-0001](0001-one-hub-and-an-agent-on-every-node.md)). A 200 answer is a JSON object that grows only by adding fields, and a reader ignores a field it does not know:

- The Agent's names `program` `agent`, its `version`, its `node`, and its `instance` identity ([ADR-0041](0041-the-update-call-answers-at-once-and-a-step-succeeds-on-a-report-naming-its-attempt.md)). Facts about the Agent and its Node that the Hub reads on demand can be added to it.
- The Hub's names `program` `hub`, its `version`, and the `caller`: the Node and the kind of the credential that was accepted.

**The status call confirms the Hub's credential.** The Hub confirms that an Agent accepts its credential, as [ADR-0041](0041-the-update-call-answers-at-once-and-a-step-succeeds-on-a-report-naming-its-attempt.md) requires before an update step succeeds, by calling the Agent's status: a 200 answer naming the Hub's version confirms it, and a 401 answer shows the Agent refuses it. The Hub can make the same call to check a Node after pairing.

**Credential forms only add.** The form this record sets, the `Authorization` header with a `Bearer` credential of these prefixes and this length, and the 401 answer, are a contract with every past and future version, as the update call's shape is ([ADR-0040](0040-the-hub-brings-every-agent-and-cli-to-its-version.md)). A later version may add a form of credential beside this one. On the update call an Agent keeps accepting every form an earlier version accepted there, so a Hub at any version can present a form an Agent at any version accepts. Every version reads the Agent's credential store and the CLI's credential file, so each changes only by adding, and a reader ignores a field it does not know. A later version that adds a form keeps the Agent's hash of the Hub credential in its store. The pairing bundle passes between programs at one version; it grows by adding fields, and its reader also ignores a field it does not know.

## Considered options

- **A rate limit on failures, as Heimdall caps redeeming a pairing code.** Heimdall's code is 40 bits and can be guessed within its life. A 256-bit token cannot, and a cap shared by every caller lets one noisy peer refuse every Agent and CLI.
- **The Agent's pairing over the network, redeeming a short code with the Hub.** It needs an open endpoint and a guessable secret with its own limit. The Hub already reaches the machine over SSH to install the Agent ([ADR-0010](0010-the-hub-pairs-an-agent-over-ssh.md)), so it can hand the credentials over the same way.
- **Revocation that also erases the Agent's hash of the Hub credential.** It needs a call to the Agent, does nothing while the Node is offline, and protects only against a stolen Hub credential, which only the Hub holds.
- **Revocation that also removes the Hub's SSH access.** The Hub would lose its way back into a Node it may need to repair or decommission.
- **A Hub credential derived from one Hub key, or kept in a file of its own, before the encrypted store exists.** Either keeps it out of the database's backups, at the cost of key handling built twice. No fleet relies on the Hub until the store lands, so the Hub keeps it in its database behind the interface that store will take over.
- **Signed tokens, such as JWTs, or mutual TLS.** They let a receiver check a credential without storing anything, and need key management, expiry, and a revocation list for what a stored hash already gives.
- **A route on the Agent that only checks the credential.** A status call serves the same check and has room for more.
- **Confirming the Hub's credential by its next real call to the Agent.** An update step would wait until the Hub had work for that Agent, which can be longer than the step's bound.

## Consequences

- A Node is paired only while the Hub holds its credentials. A revoked Node's Agent and CLI are refused like a machine the Hub never paired.
- Each Node holds the Agent's credential and the CLI's credential in plain form, readable only by the managed account, and the hash of the Hub's credential.
- Until the encrypted store of [ADR-0009](0009-the-hub-holds-secrets-and-extensions-declare-them.md) exists, the Hub's database and its backups hold every Node's Hub credential in plain form, and whoever reads them can call every Agent. Moving the Hub credential into that store comes before a fleet relies on the Hub.
- Restoring the Hub's database from a backup restores the credentials it held then, including those of a Node revoked since. An operator who restores a backup revokes again every Node revoked after it was taken.
- Re-pairing a running Agent takes effect when it starts again, so pairing over SSH stops the Agent, pairs it, and starts it.
- Whoever can reach an API at its address can tell a refused credential from a refused version, but not why a credential was refused.
- Moving the Hub to a new origin means pairing every Node again.
- The `Authorization` header, the `Bearer` form, the three prefixes, and the 401 answer join the `Handspike-Version` header and the 426 answer as a contract with every version.

## Changelog

- 2026-12-08: The managed account's state folder for the CLI's credential file is `.local/state/handspike` under its home folder, whatever `XDG_STATE_HOME` says, because pairing over SSH does not see the variable an operator sets in their shell's startup files ([ADR-0046](0046-a-cli-request-acts-on-its-own-node-and-apply-pushes-the-plan-it-showed.md)).
- 2026-12-09: The Hub confirms that the Agent accepts its credential by a 200 from the Agent's status call before an update step succeeds (`apps/hub/src/update/runner.ts`), the last part of the record to land, so it is accepted. The status answer must also name the Node the Hub paired and the Hub's version.
- 2026-12-11: This record's protection of credentials rests on the tailnet, which stays required for every Node. [ADR-0047](0047-the-core-owns-primitives-lanes-and-composition-never-policy.md) lets a Node be made without joining a tailnet, so how traffic is protected off one is decided before a Node off a tailnet relies on the Hub.
- 2026-12-13: [ADR-0051](0051-the-agent-opens-an-encrypted-connection.md) exercises the bearer checks over TLS on the disposable rig. The network requirement for shipped commands remains in force.
- 2026-12-14: The Hub credential moved into the encrypted store of [ADR-0052](0052-the-hubs-store-encrypts-its-entries-under-a-key-file.md), through the interface this record set, so the database, and each backup made from then on, no longer holds it in plain form. A backup from before holds Hub credentials that stop working once each Node is paired again. A Hub whose database was restored from before a pairing or a revocation now stops until the operator confirms the restore, where this record left the operator to remember to revoke again. That rule still applies to a database copied before the store existed that is opened where no store key file and no trust file is.
- 2026-12-14: Superseded by [ADR-0053](0053-an-operator-approves-an-agents-pairing-request.md), which replaces this record's pairing: an operator approves a pairing request the Agent sends, the Agent makes its own credential and the CLI's, and the pairing bundle and `node pair` are removed. ADR-0053 carries this record's other rules forward: the three credentials, their checks, the 401 answer, revocation and the status call.
