---
type: adr
title: "ADR-0042 - Every call carries a bearer credential, and the Hub pairs and revokes a Node"
description: "Each call between the Hub and an Agent, and each request from a CLI to the Hub, carries a bearer credential of a named kind, which the receiver checks by its SHA-256 hash after the version check. The Hub pairs a Node by making its three credentials and handing them over in one bundle, and revokes a Node by ending them, without touching SSH trust. Every refusal is one fixed 401 answer. The Agent's status call confirms that it accepts the Hub's credential."
status: proposed
created: 2026-12-01
modified: 2026-12-01
---

# ADR-0042 - Every call carries a bearer credential, and the Hub pairs and revokes a Node

## Context

[ADR-0010](0010-the-hub-pairs-an-agent-over-ssh.md) has the Hub make three credentials when it pairs a Node: the Agent's, to report to the Hub; the Hub's, to call that Agent; and the CLI's, for the managed account to send requests to the Hub. The side that checks a credential keeps only what it needs to check it, and the Hub can revoke a Node. It leaves open what a credential is, how a receiver checks it, how it reaches the Node, and what a refusal looks like.

Two records left questions here. [ADR-0040](0040-the-hub-brings-every-agent-and-cli-to-its-version.md) has an Agent accept the update call from a Hub at any version, so an Agent must keep accepting the credential form an earlier Hub presents. [ADR-0041](0041-the-update-call-answers-at-once-and-a-step-succeeds-on-a-report-naming-its-attempt.md) lets an update step succeed only once the Hub has confirmed the Agent accepts its credential, which a report cannot show, since a report proves only that the Agent reaches the Hub.

The Hub and the Agent serve plain HTTP on the tailnet ([ADR-0033](0033-the-hub-makes-a-machine-a-node-over-ssh.md)), which encrypts and authenticates each peer's traffic, so a credential travels inside the tailnet's encryption.

## Decision

**Three credentials, each of one kind.** A credential is a bearer token: a prefix naming its kind, followed by 32 random bytes written in base64url without padding, 43 characters.

| Kind | Prefix | Presented by | To | Checked by its hash on |
|---|---|---|---|---|
| Agent | `hs_agent_` | The Agent | The Hub | The Hub |
| Hub | `hs_hub_` | The Hub | That Node's Agent | The Agent |
| CLI | `hs_cli_` | The CLI on the Node, as the managed account | The Hub | The Hub |

The prefix makes a credential recognizable to a secret scanner and lets a receiver refuse a credential of the wrong kind without looking it up. A credential belongs to one Node.

**A call presents its credential in the `Authorization` header** as `Bearer <credential>`. The receiver checks the `Handspike-Version` header first, answering 426 as [ADR-0040](0040-the-hub-brings-every-agent-and-cli-to-its-version.md) says, and then the credential. Health is outside both checks. Every other path under `/api/v1`, the update call included, requires a credential.

**The receiver checks a credential by its hash.** The side that checks a credential keeps its SHA-256 hash and never the credential. The Hub looks a presented credential up by its hash, which finds the Node and the kind. The Agent compares the hash of a presented credential with the one it keeps in constant time. A 256-bit random token needs no salt or slow hash: nothing about it can be guessed, and SHA-256 of it reveals nothing.

The Hub accepts a credential only when its kind matches the program the `Handspike-Version` header names: an Agent credential from `agent`, a CLI credential from `cli`. The Agent accepts only the Hub credential of its own Node, from `hub`. Once accepted, the call carries the Node it came from, and the Hub checks a request against that Node's grants ([ADR-0015](0015-grants-set-what-a-node-may-ask.md)).

**Every refusal is the same answer.** A missing, malformed, unknown, revoked, or wrong-kind credential is answered HTTP 401 with the header `WWW-Authenticate: Bearer` and the body `{"code":"unauthenticated"}`. The answer does not say which check failed. There is no rate limit: a limit protects a secret that can be guessed, such as a short pairing code, and a 256-bit token cannot be guessed, while a cap on failures would let any peer on the tailnet shut the fleet out by sending bad credentials.

**A credential is never written where it can leak.** No credential appears in a log, an error message, a command's arguments, or the answer to any call but the pairing bundle. A message about a malformed credential or bundle names the field, never its value.

**The Hub pairs a Node.** Pairing makes all three credentials at once, in one transaction on the Hub's database:

1. The Hub records the Node by its identity ([ADR-0001](0001-one-hub-and-an-agent-on-every-node.md)), keeps the hashes of the Agent and CLI credentials, and keeps the Hub credential itself, since it presents it.
2. It hands the three credentials over in one **pairing bundle**: a JSON object naming the Node, the Hub's origin, and the three credentials. The bundle travels only through standard output and standard input, never as an argument, so it never shows in a process list.
3. The Agent's pairing command reads the bundle from standard input, as the managed account, while the Agent is stopped. It writes the Agent's credential store: the Node, the Hub's origin, the Agent credential, and the hash of the Hub credential. It writes the CLI's credential file, mode 0600, in the managed account's state folder: the Node, the Hub's origin, and the CLI credential.

Pairing a Node that is already paired, or that was revoked, replaces all three credentials, so the earlier ones stop working at once. The Agent reads its credential store when it starts, so it takes new credentials on its next start. An Agent whose store holds no Hub credential refuses every call but health.

Until a request carries it ([ADR-0014](0014-the-cli-is-a-remote-control-for-the-hub.md)), pairing and revocation are commands of the Hub's own command line, run on the Hub's machine. They manage whom the Hub service trusts, as its other commands manage the service. Making a machine a Node runs pairing over SSH ([ADR-0033](0033-the-hub-makes-a-machine-a-node-over-ssh.md) step 4): the Hub makes the bundle and pipes it to the Agent's pairing command.

**A credential goes only to the Hub that issued it.** The Agent and the CLI send their credential only to the origin their pairing bundle named. Moving the Hub to another address means pairing every Node again.

**The Hub revokes a Node on the Hub alone.** Revoking a Node ends its three credentials: the Hub deletes the hashes of its Agent and CLI credentials, so it refuses them from then on, and deletes the Hub credential for that Agent, so it can no longer call the Agent. The Hub credential exists nowhere else, so deleting it ends it, even while the Node is offline. The Agent keeps the hash it holds, which no one can present. Revocation keeps the Node's recorded state and history, and takes effect at once, without a restart.

Revocation never touches SSH trust ([ADR-0010](0010-the-hub-pairs-an-agent-over-ssh.md)). The Hub's key, its account on the Node, and the Node's pinned host key stay, so the Hub can still reach a revoked Node over SSH to repair it, pair it again, or take it out of the fleet.

**The status call.** The Hub and the Agent each serve `GET /api/v1/status` behind the version check and the credential check. A 200 answer is a JSON object that grows only by adding fields, and a reader ignores a field it does not know:

- The Agent's names `program` `agent`, its `version`, its `node`, and its `instance` identity ([ADR-0041](0041-the-update-call-answers-at-once-and-a-step-succeeds-on-a-report-naming-its-attempt.md)). More of the Node's status can be added to it.
- The Hub's names `program` `hub`, its `version`, and the `caller`: the Node and the kind of the credential that was accepted.

**The status call confirms the Hub's credential.** The Hub confirms that an Agent accepts its credential, as [ADR-0041](0041-the-update-call-answers-at-once-and-a-step-succeeds-on-a-report-naming-its-attempt.md) requires before an update step succeeds, by calling the Agent's status: a 200 answer naming the Hub's version confirms it, and a 401 answer shows the Agent refuses it. The Hub can make the same call to check a Node after pairing.

**Credential forms only add.** The form this record sets, the `Authorization` header with a `Bearer` credential of these prefixes and this length, the 401 answer, and the Agent credential store's keys for the credential are a contract with every past and future version, as the update call's shape is ([ADR-0040](0040-the-hub-brings-every-agent-and-cli-to-its-version.md)). A later version may add a form of credential beside this one, and keeps accepting this one on the update call, so a Hub at any version can present this form and an Agent at any version accepts it. A later version that adds a form keeps the Agent's hash of the Hub credential in its credential store, which changes only by adding ([ADR-0040](0040-the-hub-brings-every-agent-and-cli-to-its-version.md)). The pairing bundle and the CLI's credential file pass between programs at one version and grow by adding fields.

## Considered options

- **A rate limit on failures, as Heimdall caps redeeming a pairing code.** Heimdall's code is 40 bits and can be guessed within its life. A 256-bit token cannot, and a cap shared by every caller lets one noisy peer refuse every Agent and CLI.
- **The Agent's pairing over the network, redeeming a short code with the Hub.** It needs an open endpoint and a guessable secret with its own limit. The Hub already reaches the machine over SSH to install the Agent ([ADR-0010](0010-the-hub-pairs-an-agent-over-ssh.md)), so it can hand the credentials over the same way.
- **Revocation that also erases the Agent's hash of the Hub credential.** It needs a call to the Agent, does nothing while the Node is offline, and protects only against a stolen Hub credential, which exists only on the Hub.
- **Revocation that also removes the Hub's SSH access.** The Hub would lose its way back into a Node it may need to repair or decommission.
- **Signed tokens, such as JWTs, or mutual TLS.** They let a receiver check a credential without storing anything, and need key management, expiry, and a revocation list for what a stored hash already gives.
- **A credential check route on the Agent that does nothing else.** A status call serves the same check and has room for the Node's status.
- **Confirming the Hub's credential by its next real call to the Agent.** An update step would wait until the Hub had work for that Agent, which can be longer than the step's bound.

## Consequences

- A Node is paired only while the Hub holds its credentials; an unpaired or revoked Node's Agent and CLI are refused like a stranger.
- Each Node holds the Agent's credential and the CLI's credential in plain form, readable only by the managed account, and the hash of the Hub's credential. The Hub's database holds every Node's Hub credential in plain form, so it is as sensitive as the secrets the Hub holds ([ADR-0009](0009-the-hub-holds-secrets-and-extensions-declare-them.md)), and its backups with it.
- Re-pairing a running Agent takes effect when it starts again, so pairing over SSH stops the Agent, pairs it, and starts it.
- Whoever can reach an API at its address can tell a refused credential from a refused version, but not why a credential was refused.
- Moving the Hub to a new address means pairing every Node again.
- The `Authorization` header, the `Bearer` form, the three prefixes, and the 401 answer join the `Handspike-Version` header and the 426 answer as a contract with every version.
