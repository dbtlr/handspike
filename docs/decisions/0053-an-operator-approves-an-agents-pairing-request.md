---
type: adr
title: "ADR-0053 - An operator pairs an Agent by approving its pairing request, and each program presents a bearer credential"
description: "An Agent that is given the Hub's address sends a pairing request that holds only the hashes of credentials it made. The pairing request grants nothing. The Agent shows a one-time pairing code, and an operator gives it to the Hub's approve command, which pairs only the pairing request that code made. The code also proves the approval to the Agent. The Hub serves only TLS under its trust anchor, which the Agent takes at pairing. The bearer credentials, their checks, revocation and the status call stay as ADR-0042 set them."
status: accepted
created: 2026-12-14
modified: 2026-12-17
---

# ADR-0053 - An operator pairs an Agent by approving its pairing request, and each program presents a bearer credential

## Context

[ADR-0042](0042-bearer-credentials-and-the-hub-pairs-and-revokes-a-node.md) had the Hub make a Node's three credentials and hand the Node its part in a pairing bundle. The credentials worked from the moment the Hub made them, before any Agent held them, and pairing a Node again replaced its credentials at once. The bundle named the Hub only by its origin, and the credentials then travelled over plain HTTP, which only a protected network kept private.

Three things changed. An operator now installs the Agent and gives it the Hub's address, so the Hub needs no SSH login to pair a Node. Handspike encrypts every network itself, so a caller must know the Hub by more than an address ([ADR-0051](0051-the-agent-opens-an-encrypted-connection.md)). And trust is never granted because something asked for it: an operator approves one specific Agent.

An address locates a service and does not prove which service answers. Whatever the operator carries between the machine and the Hub must prove each to the other.

This record supersedes ADR-0042. It replaces that record's pairing and carries its other rules forward, which the last section restates.

## Decision

### The Agent asks, and the pairing request grants nothing

Pairing works for a standard account without sudo. It grants no standing privilege and installs no sudo rule. CLI grants still come from Fleet configuration, and the operator prepares any local permissions independently ([ADR-0050](0050-authorize-sudo-for-one-apply-run.md)).

An operator runs `handspike-agent pair --hub <origin> --node <identity>` as the managed account, while the Agent is stopped. The origin is HTTPS. The command refuses any other scheme.

1. **The Agent takes the anchor.** It reads the certificate of the Hub's trust anchor from `GET /api/v1/pairing/anchor`. It cannot verify the Hub's certificate on this one call, because it holds nothing yet to verify it against. The call carries the Agent's version and nothing else. From then on the Agent accepts only a serving certificate that this anchor's key signed and that names the origin, as ADR-0051 has every caller do.
2. **The Agent makes its own credentials and a pairing code.** It makes the Agent credential, the CLI credential and the code, and writes them, with the origin, the Node identity and the anchor, to a pairing request file of mode 0600 in its state folder. It writes the file before it sends anything, so the Hub never holds a pairing request whose credentials the Agent lost.
3. **The Agent sends a pairing request.** It posts the Node identity, the SHA-256 hashes of the two credentials, and the pairing request's signature to `POST /api/v1/pairing/requests`. No credential and no code leaves the machine.
4. **The Agent shows the pairing code and waits.** It reads `GET /api/v1/pairing/requests/<signature>` until the pairing request is approved or has ended. With `--no-wait` it shows the code and exits.

The three pairing paths are behind the version check of [ADR-0040](0040-the-hub-brings-every-agent-and-cli-to-its-version.md), so an Agent outside the Hub's window is answered 426 before it asks. They are outside the credential check: the Agent presents no credential until it has verified an approval.

A pending pairing request is not a pairing. The Hub keeps it apart from the credentials it accepts, so the Agent credential of a pending pairing request is refused like one the Hub never saw. The pairing request changes nothing the Hub holds for the Node identity it names. A Node that is already paired keeps reporting, keeps its Agent connection and keeps its CLI.

**A pairing request is pending, approved or ended.**

- It is **pending** for 15 minutes from when it arrives, by the Hub's clock. The Hub holds at most 4 pending pairing requests for one Node identity and 64 in all, and answers 429 past either limit.
- It is **approved** from its approval for as long as the pairing it made stands.
- It has **ended** when it expired or was refused. The Hub keeps an ended pairing request for one day, so that the Agent learns which of the two happened and so that the Hub knows its code if it is given later. Ended pairing requests do not count toward the limits.

The read answers `pending` with the time the pairing request expires by the Hub's clock, `approved`, `refused` or `expired`, and 404 for a signature the Hub does not hold. Posting a pairing request the Hub already holds changes nothing and answers with that pairing request's state.

**The pairing request file has one way out of every state.** When `pair` finds a pairing request file, it reads that pairing request on the Hub before it does anything else, with or without `--no-wait`:

| What `pair` finds | What it does |
|---|---|
| The file names another origin or another Node identity | Removes the file and starts a new pairing request |
| Approved, with a correct proof | Finishes the pairing, as below |
| Approved, with a proof that fails | Removes the file and ends with an error. The Agent stays unpaired |
| Pending | Shows the code again and waits, or exits with `--no-wait` |
| Refused, expired, or not held | Removes the file and says which. Running `pair` again starts a new pairing request |
| The Hub cannot be reached or verified, and the file is less than 15 minutes old | Keeps the file and ends with an error that says when it lapses |
| The Hub cannot be reached or verified, and the file is older | Removes the file and starts a new pairing request |

A new pairing request takes the anchor again and makes new credentials and a new code. So a file that holds a wrong anchor, or the anchor of a Hub whose store was reset since, is replaced within 15 minutes without anyone editing it.

### The pairing code

The pairing code is 80 random bits that the Agent makes for one pairing request, written in Crockford's base 32 as four groups of four characters, such as `K7QM-D2XP-0A9R-TNCH`. Reading a code is case-insensitive, ignores hyphens and spaces, and takes `I` and `L` as `1` and `O` as `0`.

The code is a key that the Agent makes and the operator carries to the Hub. It is never sent to the Hub's API. Two values are made with it, each an HMAC-SHA256 keyed by the code's 10 bytes over the canonical JSON of an object:

| Value | Made by | Object |
|---|---|---|
| The pairing request's **signature** | The Agent | `agent_credential_sha256`, `cli_credential_sha256` and `node` as the pairing request carries them, `anchor_sha256`, and `purpose` `handspike-pairing-request-1` |
| The approval's **proof** | The Hub | `hub_credential_sha256`, the pairing request's `signature`, and `purpose` `handspike-pairing-approval-1` |

`anchor_sha256` is the SHA-256 of the anchor certificate's DER form. The signature, the proof and each hash are written in lowercase hexadecimal.

The signature proves the Agent to the Hub. Given the code, the Hub computes the signature of each pairing request it holds from its own anchor and what the pairing request carried. The result equals the signature a pairing request carries only when whoever made it held the code and took this Hub's anchor. A party between them that shows the Agent another anchor, or changes a hash, cannot make a signature that matches, because it does not hold the code.

The proof proves the Hub to the Agent. Only a Hub that was given the code can make it. The Agent accepts an approval only when its proof is correct, so a party that answers in the Hub's place cannot pair an Agent to itself.

**The code is a secret while its pairing request is pending.** Whoever reads it then, and can also post to the Hub or sits on the network between the Agent and the Hub, can try to pair in the Agent's place. So on the machine the code is shown to the operator and written to the pairing request file, and appears nowhere else: not in a log, a report or the state-shift log.

**The Hub spends a code so that it works once.** The Hub stores no code. It keeps a SHA-256 digest of each code that `node approve` was given and that made the signature of any pairing request the Hub held, and it refuses a code whose digest it keeps. So a code is spent when it approves a pairing request, and also when it is given after its pairing request expired or was refused. A code the Hub was never given, whose pairing request ended more than a day ago, is the one case the Hub cannot know, which is why an operator gives the Hub only a code the Agent is showing now.

### An operator approves one pairing request on the Hub

Pairing requests are managed from the Hub's own command line, on the Hub's machine, as pairing and revocation were ([ADR-0014](0014-the-cli-is-a-remote-control-for-the-hub.md)).

- `handspike-hub node requests` lists the pending pairing requests: a number, the Node identity, when the pairing request arrived, when it expires, and what the Hub holds under that identity, which is nothing, a pairing, a revocation, or a pairing to make again. The Hub holds no code to show. The operator must bring the code from the machine where the Agent runs.
- `handspike-hub node approve <node> --code <code>` approves the one pending pairing request for that Node identity whose signature the code makes.
- `handspike-hub node refuse <number>` refuses a pending pairing request, which ends it.

`node approve` refuses in each of these cases, and says which:

| Case | The code |
|---|---|
| The Hub keeps the code's digest: it was given before | Stays spent |
| The code makes the signature of an ended pairing request, or of more than one pairing request, under this Node identity or any other. More than one happens only when another party read the code | Is spent, and the Hub refuses every pending pairing request it matched |
| The code makes no signature the Hub holds for that identity: a wrong code, a wrong Node identity, or a pairing request that never reached this Hub | Is not recorded |
| The one pairing request it matches names a paired Node, and `--replace` was not given | Is not spent, so the operator can give it again with `--replace` |

The code is an argument of `node approve`, where a credential may never be. An approval spends it as the command runs. A command that was refused without spending the code leaves a code in the shell's history that still works for what is left of its 15 minutes. A second pairing request made with that code makes `node approve` refuse both.

Approval makes the pairing, in one transaction on the Hub's database. The Hub records the Node identity, keeps the two hashes the pairing request carried as the Agent and CLI credentials, makes the Hub credential and puts it in the store, raises the trust count ([ADR-0052](0052-the-hubs-store-encrypts-its-entries-under-a-key-file.md)), keeps the code's digest, and refuses every other pending pairing request for that Node identity. Only then does the Hub accept the Agent's and the CLI's credentials.

The Agent's next read of its pairing request is answered as approved, with the hash of the Hub credential and the proof. The Agent checks the proof, and then writes its credential store and the CLI's credential file, each with the anchor added, removes what it kept from an earlier pairing, and removes the pairing request file. It writes the store before it removes the file, so an interruption between the two is repaired by running `pair` again. An Agent that was interrupted before it read the approval takes it later, since the read answers as approved for as long as the pairing stands. That answer holds one hash and a proof made with a spent code, neither of them a secret.

**A pairing request that names a paired Node is a replacement, and needs its own word.** `node approve` refuses it and says that the Node is paired. `node approve --replace` with the code approves it: in the same transaction the Hub ends the Node's earlier three credentials, and it closes the Node's Agent connection as revocation does. A Node is paired, for this rule, while the Hub holds all three of its credentials. A revoked Node, and a Node whose pairing must be made again, need no `--replace`: the Hub holds no working pairing to protect, and approval ends whatever hashes it still kept. A replacement that is never approved leaves the Agent's credential store untouched, so an Agent that starts again runs under its earlier pairing.

Until the Hub's calls move onto the Agent connection, `node approve` takes the address of the Agent's listener as `--agent-url`, as `node pair` did. The Hub calls an Agent only at that address. A Node approved without one receives no call from the Hub, so its Hub credential never travels.

### The Hub serves only TLS, under its trust anchor

`handspike-hub serve` makes the Hub's trust anchor the first time it starts, keeps it in the store, and serves only TLS with a serving certificate the anchor's key signed, as ADR-0051 describes. `serve` is told the names and addresses callers reach the Hub at, and issues the certificate for them. It serves no plain HTTP.

The Agent keeps the anchor in its credential store and the CLI keeps it in its credential file. Each verifies the Hub by it on every call, before it presents its credential. A credential store or a credential file that holds no anchor, or names an origin that is not HTTPS, is not a pairing. The Agent then does what an Agent whose store holds no Hub credential does: it refuses every call but health, never checks in and opens no Agent connection. The CLI says the Node must be paired again. Neither falls back to a public root, to plain HTTP or to another origin.

**The anchor is replaced only by resetting the store.** `handspike-hub store reset --yes` removes it, and the Hub makes another when it next serves. Every Agent and CLI then refuses the Hub, whose certificates the anchor they hold did not sign, until its Node is paired again. The reset leaves the Hub in the state ADR-0052 gives it: each Node's Agent and CLI hashes stay, its Hub credential is gone, and `node list` shows its pairing as one to make again. Nothing learns a new anchor by reconnecting.

**The Hub ends every pairing made by a bundle.** Those credentials travelled without the Hub's encryption and their holders have no anchor. The migration that adds pairing requests removes the Agent and CLI hashes and the Hub credential of every Node. It keeps each Node's recorded state and history. `node list` shows each such pairing as one to make again.

### The Agent connection, and what the Hub knows about a Node

A paired Agent opens the Agent connection of ADR-0051 to its Hub and answers the Hub's probe. In this record the Agent connection carries only the probe. The Hub still pushes a run, and makes the status call and the update call, by calling the Agent's listener, over plain HTTP that only a protected network keeps private. Moving those calls onto the Agent connection is decided with that work.

The Hub checks an Agent connection's credential again at each 15-second check and before it sends a probe. It closes an Agent connection whose credential it no longer accepts. So revocation and replacement refuse a Node's credentials at once, and close its Agent connection by the next check.

`node list` tells these apart for each Node identity the Hub holds, and says for each whether a pending pairing request names it:

| State | What the Hub holds under the identity |
|---|---|
| Pending | No pairing and no history, and at least one pending pairing request |
| Paired | An approved pairing whose Agent has not reported under it. The machine is a Node only from that report |
| Reported | A report that presented this pairing's Agent credential |
| Ready | A report under this pairing, and an open Agent connection that answered the probe the Hub sent when it opened |
| To pair again | A Node whose Hub credential the Hub no longer holds, after a store reset or a migration |
| Revoked | A Node an operator revoked |

A delayed first report, such as that of an Agent that starts at its account's next login, leaves the pairing in the paired state. It is not a reason to pair again.

The serving Hub records in its database when an Agent connection opens and when it closes, and records every Agent connection as closed when it starts. `node list` reads that record.

### Adoption runs the same exchange over SSH

Adoption ([ADR-0033](0033-the-hub-makes-a-machine-a-node-over-ssh.md)) pairs through this exchange and through no other. Over the SSH connection whose host keys it pinned, the Hub runs the Agent's `pair --no-wait` on the machine as the managed account, reads the pairing code it prints, approves that pairing request itself, and runs `pair` again to finish. The pinned SSH connection is the trusted path an operator otherwise provides: the code crosses it, and the Hub holds the code in memory until it has approved.

Adoption pairs only when the Agent does not hold the pairing the Hub holds, as before. It then approves with replacement when the Node is paired. Adopting a Node again when nothing changed makes no pairing request.

The bootstrap password reaches `node adopt` and `node inspect` on standard input. The declaration file no longer has a `bootstrap.password` field, and a file that holds one is refused with a message that names the field. So the password is never in a file ([ADR-0045](0045-the-hubs-ssh-executor-runs-the-local-executor-on-the-far-machine.md)).

`handspike-hub node pair` and the pairing bundle are removed. The Agent's `pair` no longer reads a bundle.

### What ADR-0042 set that stays

These rules are ADR-0042's, unchanged except where a sentence says so. One rule of ADR-0042 is dropped: that pairing runs the Agent's binary at the Hub's own version, with the Hub installing it first. An Agent that an operator installed is at the version the operator installed. A pairing request from outside the Hub's window is answered 426, and the operator installs a build inside the window before running `pair` again. Adoption still places the Hub's own build before it pairs.

**Three credentials, each of one kind.** A credential is a bearer token: a prefix naming its kind, followed by 32 random bytes written in base64url without padding, 43 characters. Each belongs to one Node.

| Kind | Prefix | Made by | Presented by | To | Checked on |
|---|---|---|---|---|---|
| Agent | `hs_agent_` | The Agent | The Agent | The Hub | The Hub |
| Hub | `hs_hub_` | The Hub | The Hub | That Node's Agent | The Agent |
| CLI | `hs_cli_` | The Agent | The CLI on the Node, as the managed account | The Hub | The Hub |

Who makes each credential is new. Under ADR-0042 the Hub made all three.

**Every call and request presents its credential in the `Authorization` header** as `Bearer <credential>`. The receiver checks the `Handspike-Version` header first, answering 426, and then the credential. Health is outside both checks. The three pairing paths are outside the credential check. Every other path under `/api/v1`, the update call included, requires a credential.

**The receiver checks a credential by its hash.** The side that checks a credential keeps its SHA-256 hash and never the credential. The Hub looks a presented credential up by its hash, which finds the Node and the kind. The Agent compares the hash of a presented credential with the one it keeps in constant time. The Hub accepts a credential only when its kind matches the program the `Handspike-Version` header names. The Agent accepts only the Hub credential of its own Node, from `hub`. Once accepted, the call or request carries the Node it came from, and the Hub checks a request against that Node's grants ([ADR-0015](0015-grants-set-what-a-node-may-ask.md)).

**Every refusal is the same answer.** A missing, malformed, unknown, revoked, or wrong-kind credential is answered HTTP 401 with the header `WWW-Authenticate: Bearer` and the body `{"code":"unauthenticated"}`. The answer does not say which check failed. There is no limit on failed credentials: a 256-bit token cannot be guessed, and a cap on failures would let any peer shut the fleet out.

**A credential is never written where it can leak.** No credential appears in a log, an error message, a command's arguments, or the answer to any call or request. A message about a malformed credential or file names the field, never its value.

**The Hub keeps its own credential for each Agent** in its store ([ADR-0052](0052-the-hubs-store-encrypts-its-entries-under-a-key-file.md)), and reads it through one interface.

**A credential goes only to the Hub it was paired with.** The Agent and the CLI send their credential only to the origin the Agent paired at, and only to a Hub that the anchor verifies. Moving the Hub to another origin means pairing every Node again.

**The Hub revokes a Node on the Hub alone.** Revoking a Node ends its three credentials: the Hub deletes the hashes of its Agent and CLI credentials and deletes the Hub credential for that Agent. The Agent keeps the hash it holds, which the Hub can no longer present. Revocation keeps the Node's recorded state and history, and refuses the Node's credentials at once, without a restart. It never touches SSH trust ([ADR-0010](0010-the-hub-pairs-an-agent-over-ssh.md)). It leaves pending pairing requests as they are, since each still needs an approval of its own.

**A revoked Node is left out of the Hub's work** until it is paired again. The Hub starts no step that brings it to the Hub's version and plans and pushes no run to it. The operator, or adoption, brings its Agent inside the Hub's window before it is paired again.

**The status call.** The Hub and the Agent each serve `GET /api/v1/status` behind the version check and the credential check. The Agent's answer names `program` `agent`, its `version`, its `node`, and its `instance` identity. The Hub's names `program` `hub`, its `version`, and the `caller`: the Node and the kind of the credential that was accepted. A 200 answer is a JSON object that grows only by adding fields. A 200 from the Agent's status call that names the Node the Hub paired and the Hub's version confirms that the Agent accepts the Hub's credential, as [ADR-0041](0041-the-update-call-answers-at-once-and-a-step-succeeds-on-a-report-naming-its-attempt.md) requires.

**Credential forms only add.** The `Authorization` header with a `Bearer` credential of these prefixes and this length, and the 401 answer, are a contract with every past and future version. A later version may add a form of credential beside this one. On the update call an Agent keeps accepting every form an earlier version accepted there. Every version reads the Agent's credential store and the CLI's credential file, so each changes only by adding fields, and a reader ignores a field it does not know. The anchor is such a field. A later version that adds a form keeps the Agent's hash of the Hub credential in its store. The pairing request, its answers and the pairing request file follow the same rule.

## Considered options

- **The operator carries the anchor's fingerprint to the Agent first, and approves by a code afterward.** The Agent then sends nothing to a Hub it has not verified. It costs a second transfer in the other direction, and the one code already proves the anchor: the signature of an Agent that took another anchor is one that no code makes on this Hub.
- **A code that both sides compute from the anchor and the pairing request, with no secret in it.** Such a code may be read by anyone. It proves the Agent to the Hub, but nothing proves the Hub to the Agent: a party that answers in the Hub's place can call any pairing request approved, and the Agent holds nothing to check the answer against.
- **An invitation the Hub prints and the operator pastes into the Agent.** It carries the anchor and a one-time token. The token is a secret to handle, and possession of an invitation must still not be enough, so the approval step stays.
- **A short code with a commitment exchange, as device pairing uses.** Six digits are easier to read aloud. The exchange needs two more round trips and a limit on attempts, where 80 bits need neither: nobody can find the code from a signature by trial within any useful time.
- **Reading the code from standard input or a prompt on the Hub.** It keeps the code out of the process list and, at a prompt, out of the shell's history. An Orchestrator cannot answer a prompt and would pipe the code in from a command that the history keeps as well. The code is already on the operator's screen, an approval spends it, and a second pairing request made with a code that was read makes approval refuse.
- **The Hub makes the credentials and sends them once the pairing request is approved.** Secrets then cross the network and wait on the Hub. The Hub needs only the hashes of the Agent's and the CLI's credentials, and the Agent needs only the hash of the Hub's.
- **The Hub stores no trace of a code.** Nothing on the Hub then derives from a secret. A code that was read could be used again after its pairing request ended, or after an approval, by whoever posts a new pairing request with it.
- **Revoke before pairing again.** One rule fewer. The Node is out of the Hub's work between the two steps, and stays out when the new request then fails.
- **A command that replaces the anchor alone, or a rollover that hands callers a new anchor.** After a replaced anchor every Node pairs again, which replaces its credentials too, so a second command saves nothing a reset does not. A rollover is machinery in the trust path that helps only a planned replacement.
- **Keeping the bundle for adoption.** Adoption would work unchanged. Two ways to pair would then need the same care, and one would still make credentials that work before an Agent holds them.

## Consequences

- No credential crosses the network during pairing. For a pending pairing request the Hub's database holds two hashes and a signature, none of them a secret, and for a spent code only its digest.
- Whoever can reach the Hub can post pairing requests. They grant nothing, they expire, and the limits bound what the Hub keeps. Someone who fills the limit for a Node identity delays that Node's pairing until an operator refuses the pairing requests or they expire, and can fill it again.
- The operator must read the code where the Agent runs, over a path they trust. An operator who approves a code that reached them another way has verified nothing.
- The pairing code is a secret for at most the 15 minutes its request is pending. It passes through the operator, so an Orchestrator that pairs a Node holds it in its transcript for that time.
- An Agent's credentials exist on its machine before the Hub accepts them, so a pairing request that is never approved leaves two unused credentials and a code in a file of mode 0600 until `pair` runs again.
- Every Node paired by a bundle is paired again.
- A Hub's serving names are settings of `serve`. A Hub reached at a name its certificate does not carry is refused by every caller.
- Until the Hub's calls move onto the Agent connection, a Node whose Agent has no address the Hub can call receives no run, no status call and no update call. No update step can succeed for it ([ADR-0041](0041-the-update-call-answers-at-once-and-a-step-succeeds-on-a-report-naming-its-attempt.md)), so its operator keeps its Agent inside the Hub's window. A Node that has an address still relies on a protected network for those calls.
- A Hub that stops without closing its Agent connections leaves them recorded as open until it starts again.
- A rebuilt machine is paired again with `--replace`. Every Node is paired again after the store is reset, with no `--replace`.

## Changelog

- 2026-12-14: The exchange landed with this record: the pairing code, the signature and the proof in `packages/api/src/pairing.ts`, the Hub's pairing requests and approval in `apps/hub/src/database/pairing-requests.ts`, and the Agent's `pair` in `apps/agent/src/actions/pair.ts`. The record is accepted.
- 2026-12-14: [ADR-0054](0054-the-hub-calls-an-agent-only-over-the-agent-connection.md) moves the Hub's calls onto the Agent connection. `node approve` takes no `--agent-url`, the Agent serves no status call at `GET /api/v1/status`, the Hub presents its credential in the connection's `hello`, and a Node to pair again is left out of the Hub's work as a revoked Node is. The exchange, the credentials, the states and revocation stand.
- 2026-12-15: The transcript example in Consequences assumes that the Orchestrator reads the pairing code. The operator chooses who approves and how to convey the code privately. The [operator skill](../../.agents/skills/handspike-operator/SKILL.md#optional-private-handoff) shows how a runner can return just the outcome and Node name. Handspike cannot control what the operator's tools record. The pairing exchange is unchanged.
- 2026-12-17: Clarify that approval leaves local privilege and CLI grants unchanged.
