---
description: Index of handspike's architecture decision records, with the status semantics that say how each one binds the work.
---

# Decision records

Each record states one decision, why it was made, and what it rules out.

Handspike merges two earlier private tools, `fleet` and `hq`. `hq` supplied the starting code: a reconcile loop of capture, plan, and apply built on Loom. `fleet` supplied the experience of running several machines. Records 0001 to 0016 state the design the two merge into. Each is `proposed` until the code that enforces it lands.

| Status | How it binds |
|---|---|
| `proposed` | The early shape of a decision. A violation is a warning to revisit the decision or the work. |
| `accepted` | Load-bearing: plans and code rely on it, and violating it is an error. Its language is locked; change it with a new record that supersedes it. |
| `superseded` | Replaced by the record named in `superseded_by`; kept for history. |
| `deprecated` | No longer load-bearing; its `Deprecation` section says why. |

| # | Decision | Status |
|---|---|---|
| [0001](0001-one-hub-and-an-agent-on-every-node.md) | A fleet has one Hub and an Agent on every Node | proposed |
| [0002](0002-handspike-acts-only-on-upstream-configuration.md) | Handspike acts only on upstream configuration, and every change is planned first | proposed |
| [0003](0003-observed-state-and-history-live-in-the-hubs-database.md) | Observed state and history live in the Hub's database, not in git | proposed |
| [0004](0004-operations-are-routine-unless-marked-attended.md) | Operations are routine unless marked attended | proposed |
| [0005](0005-tags-are-the-only-grouping.md) | Tags are the only grouping, and configuration lives at four scopes | proposed |
| [0006](0006-a-workspace-bootstraps-once-and-links-on-every-node.md) | A workspace bootstraps once on the Hub and links on every Node | proposed |
| [0007](0007-extensions-are-packages-on-a-data-contract.md) | Extensions are packages on a data-in, data-out contract | proposed |
| [0008](0008-new-capability-starts-as-configuration.md) | New capability starts as configuration | proposed |
| [0009](0009-the-hub-holds-secrets-and-extensions-declare-them.md) | The Hub holds secrets, and extensions declare the ones they need | proposed |
| [0010](0010-pairing-establishes-trust-including-ssh.md) | Pairing establishes trust, including SSH | proposed |
| [0011](0011-the-hub-polls-for-pull-requests.md) | The pull-request route is optional, and the Hub polls for it | proposed |
| [0012](0012-handspike-changes-nodes-and-heimdall-watches-them.md) | Handspike changes Nodes; Heimdall watches them | proposed |
| [0013](0013-handspike-holds-only-what-it-wrote-in-shared-files.md) | Handspike holds only what it wrote in a file another program also writes | proposed |
| [0014](0014-the-cli-is-a-remote-control-for-the-hub.md) | The CLI is a remote control for the Hub | proposed |
| [0015](0015-grants-set-what-a-node-may-ask.md) | Grants set what a Node may ask | proposed |
| [0016](0016-a-satellite-has-no-agent-and-the-hub-acts-on-it-directly.md) | A Satellite has no Agent, and the Hub acts on it directly | proposed |
