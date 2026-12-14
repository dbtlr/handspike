---
type: adr
title: "ADR-0051 - The Agent opens an encrypted connection to the Hub"
description: "The Hub serves only TLS under a trust anchor of its own, by which the Agent and the CLI verify it. A paired Agent keeps one persistent secure WebSocket open to the Hub, which probes it."
status: accepted
created: 2026-12-13
modified: 2026-12-14
---
# ADR-0051 - The Agent opens an encrypted connection to the Hub

## Context

Today the Hub calls a listening Agent. An Agent can check in successfully from behind a router while the Hub has no route back to it. And the bearer credentials of [ADR-0042](0042-bearer-credentials-and-the-hub-pairs-and-revokes-a-node.md) rely on an encrypted network. An operator should be able to choose any network that reaches the Hub.

## Decision

The Agent opens one persistent secure WebSocket to the Hub. The Hub decides when to send work. A connection neither starts a run nor changes the capture schedule. The CLI makes its own HTTPS requests to the same Hub. The operator supplies reachability and repairs it after a failure.

**Scope.** The shipped Hub, Agent and CLI follow this contract. `handspike-hub serve` serves only TLS, every caller verifies the Hub by the anchor, and a paired Agent opens its connection and answers the probe. [ADR-0053](0053-an-operator-approves-an-agents-pairing-request.md) sets how a caller takes the anchor at pairing, how an operator approves one specific Agent, how revocation and replacement close a live Agent connection, and how the anchor is replaced. The Agent connection carries only the probe. The Hub still pushes runs, and makes the status call, the update call and the inventory refresh, by calling the Agent's listener over plain HTTP, which only a protected network keeps private ([ADR-0001](0001-one-hub-and-an-agent-on-every-node.md)). The [one-run sudo rules](0050-authorize-sudo-for-one-apply-run.md) still apply. An answered probe authorizes no work on a Node.

### Trust before contact

The Hub's TLS identity is a trust anchor: a certificate authority of its own that the Hub makes once and keeps in its store ([ADR-0052](0052-the-hubs-store-encrypts-its-entries-under-a-key-file.md)). The anchor's key signs nothing but the Hub's serving certificates. When it starts, the Hub issues a serving certificate for the names and addresses it is reached at, valid for 90 days, with a key it keeps only in memory. Each hour it checks its certificate, and when less than 30 days are left it issues another and replaces its listener, because the runtime cannot change the certificate of a listener that is open. When it cannot issue one, it keeps serving the certificate it has, warns, and tries again at the next check. The connections of the old listener close, and each Agent reconnects as below. The Hub makes both certificates with `openssl`, and the anchor's key reaches `openssl` on standard input, never in a file or an argument.

Pairing is the verified setup. The Agent takes the HTTPS origin from the operator and the anchor's certificate from the Hub, and the pairing code proves to both sides that the Agent took this Hub's anchor (ADR-0053). The Agent keeps both, and writes them into the credential file of the Node's CLI. The private keys stay on the Hub. Each caller accepts only a serving certificate that the anchor's key signed and that names the intended origin, and checks both before presenting its own credential. A public root or the address alone cannot establish trust. Require TLS from the first byte on every network. Refuse plaintext, redirects and an unexpected peer. Do not learn a replacement identity by reconnecting.

The same trust anchor survives a Hub restart and a new serving certificate, so neither needs a new verified setup. Both close the Agent's connection, which it opens again. A changed anchor requires fresh verified setup. Only a reset of the store replaces the anchor: the reset removes it, the Hub makes a new one when it next serves, and every Node is paired again (ADR-0053). Keep credentials out of arguments, diagnostics, results and history.

### Two callers

- The Agent upgrades `GET /api/v1/connection` over TLS. The Hub applies the [version window](0040-the-hub-brings-every-agent-and-cli-to-its-version.md) and then the bearer check of ADR-0053, including the existing 426 and 401 responses. Only an Agent can upgrade. The Hub gets the Node identity from the credential. The newest authenticated connection for a Node replaces the previous one. A late close or reply from the previous connection cannot affect the new one.
- The real CLI client calls `GET /api/v1/state` over HTTPS with its own version and CLI credential. The Hub returns the state of the caller's Node using the [existing contract](0046-a-cli-request-acts-on-its-own-node-and-apply-pushes-the-plan-it-showed.md). No Agent credential grants this access. Neither path changes the existing API or its compatibility window.

### Delivery and recovery

The Hub sends a text frame `probe <id>` with a fresh UUID. Only `reply <id>` on that connection completes the probe. Allow one outstanding probe per Node. Fail promptly when disconnected or busy. Fail a pending probe on replacement, disconnect or after five seconds. Never queue or replay probes. This exchange conveys no authority to execute a command.

Detect idle link loss independently of capture. The Hub checks the connection every 15 seconds and drops it after a missed response at the next check. The Agent abandons a silent connection within 45 seconds. Bound a connection attempt to ten seconds. Retry after one second, doubling consecutive delays up to 30 seconds. Reset after a healthy exchange. Stopping cancels retries. A failed verification never enables a different route.

## Consequences

A connected Agent can answer before its next check-in even when the Hub cannot call it. Each online Node costs a socket and periodic traffic. On disposable Debian and macOS measure idle traffic, CPU and memory, first delivery, recovery from an interruption and recovery from a Hub restart. Exercise the CLI and the refusal paths there too.

Run delivery, acknowledgment, withdrawal, the status call, the update call and the inventory refresh have not moved onto the Agent connection, so they still need the Agent's listener and a protected network. The Agent's reports and inventory reach the Hub over HTTPS, verified by the anchor. An unanswered probe says nothing about whether a run executed. Preserve the existing run identity, authorization and replay rules when those operations move.

## Considered options

Polling would tie delivery latency to the poll interval. A second route back to the Agent would retain the reachability problem. Client certificates would require issuing and renewing a second set of identities alongside the separate bearer credentials.

Pinning one exact serving certificate, as the first proof did, needs no certificate authority. Every caller then needs fresh verified setup whenever the certificate expires or the Hub is reached at another address.

## Changelog

- 2026-12-14: The Hub's identity is a trust anchor kept in its store, which signs short-lived serving certificates. The first proof pinned one certificate made in memory for one day.
- 2026-12-14: The shipped programs enforce this record: `handspike-hub serve` serves only TLS under the anchor in its store, the Agent and the CLI verify the Hub by the anchor they took at pairing, and a paired Agent opens its connection, which the Hub probes and records as ready. [ADR-0053](0053-an-operator-approves-an-agents-pairing-request.md) supplies the verified setup, the approval of one specific Agent, the closing of a revoked Node's Agent connection and the anchor's replacement, which this record left to pairing. The record is accepted.
- 2026-12-14: [ADR-0054](0054-the-hub-calls-an-agent-only-over-the-agent-connection.md) moves the Hub's calls onto the Agent connection, after a `hello` in which the Hub presents its credential, and lets an Agent at any version open the connection. The statements here that the connection carries only the probe, and that the Hub applies the version window to it, no longer hold. The trust anchor, the two callers, the probe and the timings of delivery and recovery stand.
