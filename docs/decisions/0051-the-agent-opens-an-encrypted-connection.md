---
type: adr
title: "ADR-0051 - The Agent opens an encrypted connection to the Hub"
description: "How the rig proves immediate delivery and verifies the Hub for both the Agent and the CLI."
status: proposed
created: 2026-12-13
modified: 2026-12-13
---
# ADR-0051 - The Agent opens an encrypted connection to the Hub

## Context

Today the Hub calls a listening Agent. An Agent can check in successfully from behind a router while the Hub has no route back to it. And the bearer credentials of [ADR-0042](0042-bearer-credentials-and-the-hub-pairs-and-revokes-a-node.md) rely on an encrypted network. An operator should be able to choose any network that reaches the Hub.

## Decision

The Agent opens one persistent secure WebSocket to the Hub. The Hub decides when to send work. A connection neither starts a run nor changes the capture schedule. The CLI makes its own HTTPS requests to the same Hub. The operator supplies reachability and repairs it after a failure.

**Scope.** Only the disposable rig exercises this contract. It proves a harmless round trip and a CLI state read. It runs no Agent listener. No shipped command opts into this path or falls back from it. Until migration, the existing commands still require the protected network, pairing bundle and inbound route for pushes described in [ADR-0001](0001-one-hub-and-an-agent-on-every-node.md) and ADR-0042. In particular the [one-run sudo rules](0050-authorize-sudo-for-one-apply-run.md) still apply. Never use the proof to authorize work on a real Node.

### Trust before contact

Handspike generates a disposable Hub TLS identity. The rig stands in for verified setup. It supplies the intended HTTPS origin and the Hub's public trust anchor to each client independently of that connection. The private key stays on the Hub. Each client checks the certificate against the supplied trust anchor and the intended name before presenting its own credential. A public root or the address alone cannot establish trust. Require TLS from the first byte on every network. Refuse plaintext, redirects and an unexpected peer. Do not learn a replacement identity by reconnecting.

The same trust anchor must survive a Hub restart. A changed anchor requires fresh verified setup. The proof has no renewal or permanent enrollment. Operator approval of a specific pending Agent, protected storage, revocation of live sessions and key renewal belong with pairing before ordinary use. Only synthetic credentials are used here. Keep them out of arguments, diagnostics, results and history.

### Two callers

- The Agent upgrades `GET /api/v1/connection` over TLS. The Hub applies the [version window](0040-the-hub-brings-every-agent-and-cli-to-its-version.md) and then the bearer check from ADR-0042, including the existing 426 and 401 responses. Only an Agent can upgrade. The Hub gets the Node identity from the credential. The newest authenticated connection for a Node replaces the previous one. A late close or reply from the previous connection cannot affect the new one.
- The real CLI client calls `GET /api/v1/state` over HTTPS with its own version and CLI credential. The Hub returns the caller's fixture state using the [existing contract](0046-a-cli-request-acts-on-its-own-node-and-apply-pushes-the-plan-it-showed.md). No Agent credential grants this access. Neither path changes the existing API or its compatibility window.

### Delivery and recovery

The Hub sends a text frame `probe <id>` with a fresh UUID. Only `reply <id>` on that connection completes the request. Allow one outstanding request per Node. Fail promptly when disconnected or busy. Fail a pending request on replacement, disconnect or after five seconds. Never queue or replay probes. This exchange conveys no authority to execute a command.

Detect idle link loss independently of capture. The Hub checks the connection every 15 seconds and drops it after a missed response at the next check. The Agent abandons a silent connection within 45 seconds. Bound a connection attempt to ten seconds. Retry after one second, doubling consecutive delays up to 30 seconds. Reset after a healthy exchange. Stopping cancels retries. A failed verification never enables a different route.

## Consequences

A connected Agent can answer before its next check-in even when the Hub cannot call it. Each online Node costs a socket and periodic traffic. On disposable Debian and macOS measure idle traffic, CPU and memory, first delivery, recovery from an interruption and recovery from a Hub restart. Exercise the CLI and the refusal paths there too.

The proof leaves run delivery, acknowledgment, withdrawal, reporting, inventory, updates, standalone Hub commands and migration to the management work. An unanswered probe says nothing about whether a run executed. Preserve the existing run identity, authorization and replay rules when those operations move.

## Considered options

Polling would tie delivery latency to the poll interval. A second route back to the Agent would retain the reachability problem. Client certificates would require issuing and renewing a second set of identities alongside the separate bearer credentials.
