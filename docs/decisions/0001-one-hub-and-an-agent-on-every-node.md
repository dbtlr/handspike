---
type: adr
title: "ADR-0001 - A fleet has one Hub and an Agent on every Node"
description: "Each fleet has exactly one Hub service. Every Node has a stable identity and runs an Agent service. The Hub pushes work to the Agent's API, and the Agent reports to the Hub's API and checks in on a schedule."
status: proposed
created: 2026-11-24
modified: 2026-12-17
---
# ADR-0001 - A fleet has one Hub and an Agent on every Node

> [ADR-0054](0054-the-hub-calls-an-agent-only-over-the-agent-connection.md) changes the transport: the Hub calls an Agent only over the connection that Agent opened, under the trust anchor of [ADR-0051](0051-the-agent-opens-an-encrypted-connection.md). A Node needs a route out to the Hub and no route in.

## Context

Both predecessors delivered configuration by push from a controlling machine. A Node that was offline when a change was pushed did not receive it until someone pushed again by hand. One predecessor grew a second controlling machine so that work could continue when the first was unreachable, and the two then had to be reconciled before every delivery.

## Decision

A fleet has exactly one **Hub**: a long-running service on one Node. The Hub holds a checkout of the Fleet configuration, the recorded state of every Node, the secrets, the SSH keys that reach every Node.

Every Node, the Hub's own included, runs an **Agent**: a long-running service paired to the Hub ([ADR-0010](0010-the-hub-pairs-an-agent-over-ssh.md)). The Hub and the Agent each serve an HTTP API, and five flows connect them. Beside them, the Hub brings an Agent to its own version of handspike through the Agent's update call ([ADR-0040](0040-the-hub-brings-every-agent-and-cli-to-its-version.md)).

| Flow | Direction | What moves |
|---|---|---|
| Push | Hub calls the Agent's API | A run of operations the Hub planned for the Node ([ADR-0031](0031-the-hub-plans-and-pushes-runs-of-operations.md)). |
| Status | Agent calls the Hub's API | Each operation's status, with its detail, as it changes, carried as entries of the Agent's state-shift log in its reports. A status the Hub decides itself, such as for a run the Agent refused or never received, is recorded on the Hub alone ([ADR-0044](0044-the-hub-pushes-a-run-in-one-call-and-the-agent-logs-each-status.md)). |
| Report | Agent calls the Hub's API | What the Agent observes, the changes it recorded, and drift from the desired state it holds. |
| Pull | Agent calls the Hub's API | On a schedule, and whenever it comes back after losing its connection, the Agent checks in and replays what changed. If the Node is behind, the Hub plans and pushes, except for what a run that has just ended left ([ADR-0031](0031-the-hub-plans-and-pushes-runs-of-operations.md)). |
| Inventory | The Agent publishes to the Hub and the Hub can ask the Agent to refresh | The latest inspection for this pairing, sent separately from reports ([ADR-0049](0049-machine-inspection-and-node-inventory.md)). |

Configuration stays on the Hub and state flows up. The Agent never sees the Fleet configuration: it receives operations that state desired state or a declared action's command, and its Node's capture scope, including inventory checks named by scripts, which tells it what to capture, and its Node's check-in interval ([ADR-0043](0043-the-agent-reports-its-state-shift-log-and-the-hub-answers-with-what-it-holds.md)). A report updates the recorded state of the Node that sent it and never changes the Fleet configuration.

An item an Agent observes is recorded whether or not the configuration declares it. It stays unmanaged until the configuration chooses to manage it.

Every Node has a stable identity by which the Hub can address it whenever it is online. A tailnet is the first source of that identity. Other sources, such as a recorded address or domain for a cloud machine, can be added later.

Each paired Agent holds one connection open to the Hub, the Agent connection ([ADR-0054](0054-the-hub-calls-an-agent-only-over-the-agent-connection.md)). The Hub pushes to a Node over it. A Node the Hub cannot reach is recorded as behind and is planned for when it next checks in.

Agents reach the Hub only through its API. An Agent has no SSH access to the Hub.

The Hub can always reach a Node over SSH. This covers making a machine a Node ([ADR-0033](0033-the-hub-makes-a-machine-a-node-over-ssh.md)), managing access, and repairing a Node whose Agent is broken. An Orchestrator can also act there directly, where handspike has no capability yet. The Hub also carries out over SSH the operations that change SSH access on a Node, including accounts and their sudo rules ([ADR-0033](0033-the-hub-makes-a-machine-a-node-over-ssh.md)). SSH is not how the Hub pushes to an Agent. A Node that must not expose its API, such as a machine reachable from the public internet, could later receive the same HTTP carried over SSH.

A place the fleet runs things that cannot run an Agent is not a Node. It is a Satellite, and the Hub acts on it directly ([ADR-0016](0016-a-satellite-has-no-agent-and-the-hub-acts-on-it-directly.md)).

Operators do not run the Hub or the Agent directly. They ask the Hub through the CLI ([ADR-0014](0014-the-cli-is-a-remote-control-for-the-hub.md)).

## Considered options

- **Push only.** A Node must be awake and reachable whenever its configuration changes, so offline Nodes fall behind.
- **Explicit applies only, started from either side.** Nothing converges without an operator starting it.
- **Several controlling machines.** Each needs its own checkout and credentials, and a delivery from one that lacks another's commits rolls those commits back.
- **A connection each Agent holds open to the Hub.** It lets the Hub act on a Node it cannot address. Stable identities make that unnecessary, and a held connection adds reconnection handling to every Agent and live state to the Hub.
- **Push as a nudge over SSH, after which the Agent pulls.** No Agent would listen on a port, and the Hub could not direct a change or follow its progress.
- **Agents reporting over SSH.** Every Agent would hold a credential that logs in to the Hub.

## Consequences

- The fleet is eventually consistent: an offline Node converges when it returns.
- The Hub is an always-on service that other Nodes depend on to change. A Node keeps running unchanged while the Hub is down.
- Every Agent serves the Hub's calls over the connection it opened to the Hub, and only after the Hub has presented its credential there.
- Every Node needs an identity the Hub can address. A Node that checks in while its Agent connection is closed is planned for and stays behind, because the Hub delivers a run only over that connection.
- Unattended delivery removes the per-apply review both predecessors relied on. [ADR-0002](0002-handspike-acts-only-on-upstream-configuration.md) moves that review to a plan before release.

## Changelog

- 2026-11-30: The Hub also holds a cache of outside sources, from [ADR-0036](0036-outside-skills-and-harness-plugins-come-from-a-pinned-commit.md).
- 2026-11-30: The Hub brings an Agent to its version through the Agent's update call, from [ADR-0040](0040-the-hub-brings-every-agent-and-cli-to-its-version.md).
- 2026-12-01: [ADR-0042](0042-bearer-credentials-and-the-hub-pairs-and-revokes-a-node.md) sets the credential the Agent checks. Health answers outside the credential check, as [ADR-0041](0041-the-update-call-answers-at-once-and-a-step-succeeds-on-a-report-naming-its-attempt.md) already has it, and the Hub and the Agent also serve a status call, which names who they are and is not the Status flow above. Pairing and revoking a Node are commands of the Hub's own command line until a request carries them.
- 2026-12-02: The Status flow travels in the Agent's reports, as entries of its state-shift log, from [ADR-0044](0044-the-hub-pushes-a-run-in-one-call-and-the-agent-logs-each-status.md).
- 2026-12-07: The Agent also receives its Node's capture scope, in the Hub's answers to its reports, from [ADR-0043](0043-the-agent-reports-its-state-shift-log-and-the-hub-answers-with-what-it-holds.md).
- 2026-12-07: Planning and applying to a Node are commands of the Hub's own command line, `node plan` and `node apply`, until a request carries them ([ADR-0031](0031-the-hub-plans-and-pushes-runs-of-operations.md)).
- 2026-12-07: The report that ends a run pushes nothing; what the run left is pushed at a report at least half a check-in interval later, from [ADR-0031](0031-the-hub-plans-and-pushes-runs-of-operations.md).
- 2026-12-08: The CLI's `plan` and `apply` are requests to the Hub ([ADR-0046](0046-a-cli-request-acts-on-its-own-node-and-apply-pushes-the-plan-it-showed.md)). `node plan` and `node apply` stay beside them, for an operator on the Hub's machine, who can apply to any paired Node.
- 2026-12-09: The Agent also receives its Node's check-in interval, from [ADR-0043](0043-the-agent-reports-its-state-shift-log-and-the-hub-answers-with-what-it-holds.md).
- 2026-12-11: A fleet writes no formulas, so no fleet formula bundle is pushed and the Hub keeps no cache of outside sources; the capture scope is what the Node's declarations name, with no workspace root, from [ADR-0047](0047-the-core-owns-primitives-lanes-and-composition-never-policy.md).
- 2026-12-13: The capture scope includes the inventory checks named by script steps. The Agent publishes inventory separately and the Hub can ask it to refresh. See [ADR-0049](0049-machine-inspection-and-node-inventory.md).
- 2026-12-14: An Agent an operator installed is paired with no SSH from the Hub: the operator runs the Agent's `pair` with the Hub's HTTPS origin and approves its pairing request on the Hub ([ADR-0053](0053-an-operator-approves-an-agents-pairing-request.md)). The Agent and the CLI reach the Hub only over TLS, verified by its trust anchor. The Hub still calls the Agent's listener, over plain HTTP, to push runs.
- 2026-12-14: The Hub calls an Agent only over the connection that Agent opened, so a Node needs a route out to the Hub and no route in ([ADR-0054](0054-the-hub-calls-an-agent-only-over-the-agent-connection.md)).
- 2026-12-17: The Hub reads the Fleet configuration from a folder, which need not be a git checkout, and the review before delivery is the plan before an apply; there is no release, from [ADR-0057](0057-the-hub-applies-the-fleet-configuration-as-it-stands-and-logs-each-change.md).
