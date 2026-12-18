---
description: Index of handspike's architecture decision records, with the status semantics that say how each one binds the work.
---

# Decision records

Each record states one decision, why it was made, and what it rules out.

Handspike merges two earlier private tools, `fleet` and `hq`. `hq` supplied the starting code: a reconcile loop of capture, plan, and apply built on Loom. `fleet` supplied the experience of running several machines. Records 0001 to 0016 state the design the two merge into. Each is `proposed` until the code that enforces it lands.

Records 0017 to 0029 restate the decisions of `hq` that bound the code copied from it, now split between `packages/engine` and the CLI in `apps/handspike`. Records 0030 onward are decisions made while building handspike. Of those, 0031 to 0033 and 0036 to 0057 extend the design and bind the same way as 0001 to 0016.

[ADR-0047](0047-the-core-owns-primitives-lanes-and-composition-never-policy.md) sets the core's boundary: handspike's core owns the machinery, a small set of primitives and lanes, and how they compose, and never a fleet's policy. It supersedes the restated records that carried `hq`'s policy, and the other records that planned an extension mechanism or a single tool's workflow. Of the restated records, it leaves out only [0021](0021-outside-skills-are-installed-with-the-skills-cli.md), superseded earlier, and [0028](0028-capture-redacts-credentials-and-keeps-a-fingerprint.md), whose redaction rules [ADR-0048](0048-whole-file-capture-keeps-hashes-and-metadata.md) carries forward for other records. Where code was built for a superseded record, it behaves as the record says until it is removed.

| Status | How it binds |
|---|---|
| `proposed` | The early shape of a decision. A violation is a warning to revisit the decision or the work. |
| `accepted` | Load-bearing: plans and code rely on it, and violating it is an error. Its language is locked; change it with a new record that supersedes it. A fact that leaves the decision unchanged, such as where the code that enforces it moved, is added as a dated entry in the record's `## Changelog` section. A later record can replace single statements of an accepted record: the later record lists them, and the accepted record's changelog names the later record. |
| `superseded` | Replaced by the record named in `superseded_by`; kept for history. |
| `deprecated` | No longer load-bearing; its `Deprecation` section says why. |

| # | Decision | Status |
|---|---|---|
| [0001](0001-one-hub-and-an-agent-on-every-node.md) | A fleet has one Hub and an Agent on every Node | proposed |
| [0002](0002-handspike-acts-only-on-upstream-configuration.md) | Handspike acts only on upstream configuration, and every change is planned first | superseded |
| [0003](0003-observed-state-and-history-live-in-the-hubs-database.md) | Observed state and history live in the Hub's database, not in git | proposed |
| [0004](0004-operations-are-routine-unless-marked-attended.md) | Operations are routine unless marked attended | proposed |
| [0005](0005-tags-are-the-only-grouping.md) | Tags are the only grouping, and configuration lives at four scopes | proposed |
| [0006](0006-a-workspace-bootstraps-once-and-links-on-every-node.md) | A workspace bootstraps once on the Hub and links on every Node | proposed |
| [0007](0007-extensions-are-packages-on-a-data-contract.md) | Extensions are packages on a data-in, data-out contract | superseded |
| [0008](0008-new-capability-starts-as-configuration.md) | New capability starts as configuration | superseded |
| [0009](0009-the-hub-holds-secrets-and-extensions-declare-them.md) | The Hub holds secrets, and declarations name the ones they need | proposed |
| [0010](0010-the-hub-pairs-an-agent-over-ssh.md) | The Hub pairs an Agent over SSH, and keeps SSH trust to itself | proposed |
| [0011](0011-the-hub-polls-for-pull-requests.md) | The pull-request route is optional, and the Hub polls for it | superseded |
| [0012](0012-handspike-changes-nodes-and-heimdall-watches-them.md) | Handspike changes Nodes; Heimdall watches them | proposed |
| [0013](0013-handspike-holds-only-what-it-wrote-in-shared-files.md) | Handspike holds only what it wrote in a file another program also writes | proposed |
| [0014](0014-the-cli-is-a-remote-control-for-the-hub.md) | The CLI is a remote control for the Hub | proposed |
| [0015](0015-grants-set-what-a-node-may-ask.md) | Grants set what a Node may ask | proposed |
| [0016](0016-a-satellite-has-no-agent-and-the-hub-acts-on-it-directly.md) | A Satellite has no Agent, and the Hub acts on it directly | proposed |
| [0017](0017-handspike-drives-native-tools.md) | Handspike drives native tools rather than replacing them | superseded |
| [0018](0018-each-harness-is-one-provider.md) | Each harness is one provider, and skills are harness-neutral | superseded |
| [0019](0019-every-app-on-a-node-has-a-declared-source.md) | Every app on a Node has a declared source, and some belong to another party | superseded |
| [0020](0020-tools-and-harnesses-track-their-latest-release.md) | Tools and harnesses track their latest release by default | superseded |
| [0021](0021-outside-skills-are-installed-with-the-skills-cli.md) | Outside skills are installed with the skills CLI | superseded |
| [0022](0022-a-workspace-is-a-declared-clone-whose-mise-config-handspike-trusts.md) | A workspace on a Node is a declared clone whose mise config handspike trusts | superseded |
| [0023](0023-rules-and-skills-live-in-agents-and-target-by-front-matter.md) | Harness rules and skills live in one agents/ folder and target by front matter | superseded |
| [0024](0024-config-files-come-from-files-and-git-config-is-set-by-key.md) | Config files come from a files/ folder, and git config is set by key | superseded |
| [0025](0025-new-workspaces-bootstrap-from-owners-and-copier-templates.md) | New workspaces bootstrap from declared owners and Copier templates | superseded |
| [0026](0026-declared-workspaces-are-t3-code-projects.md) | Declared workspaces are T3 Code projects on Nodes with its CLI | superseded |
| [0027](0027-handspike-marks-the-skills-it-installs-and-removes-them-once-undeclared.md) | Handspike marks the skills it installs and removes them once undeclared | superseded |
| [0028](0028-capture-redacts-credentials-and-keeps-a-fingerprint.md) | Capture redacts credentials and keeps a fingerprint | superseded |
| [0029](0029-shell-startup-files-are-built-from-ordered-fragments.md) | Shell startup files are built from ordered fragments | superseded |
| [0030](0030-tests-run-on-vitest-on-the-bun-runtime.md) | Tests run on Vitest, on the Bun runtime | accepted |
| [0031](0031-the-hub-plans-and-pushes-runs-of-operations.md) | The Hub plans each change and pushes it to the Agent as a run of operations | proposed |
| [0032](0032-operations-are-carried-out-by-formulas.md) | Operations are carried out by formulas, which never guess | proposed |
| [0033](0033-the-hub-makes-a-machine-a-node-over-ssh.md) | The Hub makes a machine a Node over SSH, and the Agent has the least privilege that works | proposed |
| [0034](0034-an-executor-checks-every-path-as-text.md) | An executor checks every path as text, and a `..` part rejects | accepted |
| [0035](0035-a-skills-cli-command-is-kept-to-the-folders-handspike-checked.md) | Installing or removing a skills CLI skill is kept to the folders handspike checked and backed up | superseded |
| [0036](0036-outside-skills-and-harness-plugins-come-from-a-pinned-commit.md) | Outside skills and harness plugins come from a pinned commit that the Hub fetches | superseded |
| [0037](0037-a-pinned-version-moves-only-through-a-released-change.md) | A pinned version moves only through a released change, and the Hub lists outdated pins | proposed |
| [0038](0038-skills-and-rules-target-by-one-block-and-instructions-files-are-owned-whole.md) | Skills and rules target Nodes and harnesses with one block, and a harness's instructions file is owned whole | superseded |
| [0039](0039-a-native-tool-gets-the-declared-value-and-paths-compare-in-one-form.md) | A native tool gets the declared value as written, and a path compares in one form | proposed |
| [0040](0040-the-hub-brings-every-agent-and-cli-to-its-version.md) | The Hub brings every Agent and CLI to its own version, and serves them two minor versions back | proposed |
| [0041](0041-the-update-call-answers-at-once-and-a-step-succeeds-on-a-report-naming-its-attempt.md) | The update call answers at once, and a step succeeds on a report naming its attempt | accepted |
| [0042](0042-bearer-credentials-and-the-hub-pairs-and-revokes-a-node.md) | The Hub, the Agent, and the CLI present bearer credentials, and the Hub pairs and revokes a Node | superseded |
| [0043](0043-the-agent-reports-its-state-shift-log-and-the-hub-answers-with-what-it-holds.md) | The Agent reports its state-shift log, and the Hub answers with what it holds | proposed |
| [0044](0044-the-hub-pushes-a-run-in-one-call-and-the-agent-logs-each-status.md) | The Hub pushes a run in one call, and the Agent logs each status in its state-shift log | proposed |
| [0045](0045-the-hubs-ssh-executor-runs-the-local-executor-on-the-far-machine.md) | The Hub's SSH executor runs the local executor on the far machine | proposed |
| [0046](0046-a-cli-request-acts-on-its-own-node-and-apply-pushes-the-plan-it-showed.md) | A CLI request acts on its own Node, and apply pushes only the plan it showed | accepted |
| [0047](0047-the-core-owns-primitives-lanes-and-composition-never-policy.md) | The core owns primitives, lanes, and how they compose, never policy | proposed |
| [0048](0048-whole-file-capture-keeps-hashes-and-metadata.md) | Whole-file capture keeps hashes and metadata | accepted |
| [0049](0049-machine-inspection-and-node-inventory.md) | Inspect before adoption and refresh inventory after pairing | proposed |
| [0050](0050-authorize-sudo-for-one-apply-run.md) | An operator authorizes sudo for one apply run | proposed |
| [0051](0051-the-agent-opens-an-encrypted-connection.md) | The Agent opens an encrypted connection to the Hub | accepted |
| [0052](0052-the-hubs-store-encrypts-its-entries-under-a-key-file.md) | The Hub's store encrypts its entries under a key file, and a restored database is held | accepted |
| [0053](0053-an-operator-approves-an-agents-pairing-request.md) | An operator pairs an Agent by approving its pairing request, and each program presents a bearer credential | accepted |
| [0054](0054-the-hub-calls-an-agent-only-over-the-agent-connection.md) | The Hub calls an Agent only over the Agent connection | accepted |
| [0055](0055-scheduled-jobs-and-occurrences.md) | Native schedulers run declared jobs and the Agent reports each occurrence | proposed |
| [0056](0056-network-recovery.md) | Verify recovery after a network change | proposed |
| [0057](0057-the-hub-applies-the-fleet-configuration-as-it-stands-and-logs-each-change.md) | The Hub applies the Fleet configuration as it stands, and logs each change it applies to a Node | proposed |

## Founding and restated records

The two kinds of record bind different work.

- A **restated record** (0017 to 0029) describes a rule the copied code follows today. It binds every change made to that code now.
- A **founding record** (0001 to 0016, 0031 to 0033, and 0036 to 0057) describes the system being built.

Two records conflict when they give different outcomes for the same case: one situation, such as the same file on the same Node, where following one record breaks the other. Sharing vocabulary or touching the same area is not a conflict.

Where a founding record and a restated record conflict, the phase that rebuilds that area follows the founding record. That rebuild supersedes the restated record: it marks the restated record `superseded` and links the record that replaces it. Until then, the restated record binds the copied code. ADR-0047 supersedes most restated records at once, because the code they bind leaves the core rather than being rebuilt; until that code is removed, it still behaves as they say.

Each restated record that conflicts with a founding record names it in a `Gives way to` section, with the case they disagree on.

## Where `hq`'s records went

The copied code came from `hq` with `hq`'s 17 records. Each one is restated here, partly restated, or replaced by a founding record.

| `hq` record | Disposition |
|---|---|
| 0001: the repo holds desired state, and the CLI reconciles hosts to it | Replaced by [0002](0002-handspike-acts-only-on-upstream-configuration.md), itself superseded by [0057](0057-the-hub-applies-the-fleet-configuration-as-it-stands-and-logs-each-change.md); where observed state lives, by [0003](0003-observed-state-and-history-live-in-the-hubs-database.md). |
| 0002: desired state composes from base, os, role, and host layers | Replaced by [0005](0005-tags-are-the-only-grouping.md). Its shell-fragment rule is restated as [0029](0029-shell-startup-files-are-built-from-ordered-fragments.md). |
| 0003: files are either owned by `hq` or shared with the tool that writes them | Replaced by [0013](0013-handspike-holds-only-what-it-wrote-in-shared-files.md) for files another program also writes. Gap: no founding record covers a file that only handspike writes. The copied code owns such files whole, and [0017](0017-handspike-drives-native-tools.md), [0023](0023-rules-and-skills-live-in-agents-and-target-by-front-matter.md), [0024](0024-config-files-come-from-files-and-git-config-is-set-by-key.md), and [0029](0029-shell-startup-files-are-built-from-ordered-fragments.md) say which. Its rule for the machine-only `.local` shell files is restated in 0029. |
| 0004: a controller pushes to an agent on each host | Replaced by [0001](0001-one-hub-and-an-agent-on-every-node.md) and [0014](0014-the-cli-is-a-remote-control-for-the-hub.md). |
| 0005: secrets are resolved by the controller and never stored in the repo | Replaced by [0009](0009-the-hub-holds-secrets-and-extensions-declare-them.md). Its capture redaction is restated as [0028](0028-capture-redacts-credentials-and-keeps-a-fingerprint.md). |
| 0006: drive native package tools | Restated as [0017](0017-handspike-drives-native-tools.md). |
| 0007: harnesses plug in through adapters | Restated as [0018](0018-each-harness-is-one-provider.md). |
| 0008: hosts declare access and lifecycle | Not restated. The fields remain, and nothing acts on them; see the differences below. |
| 0009: every app has a declared source | Restated as [0019](0019-every-app-on-a-node-has-a-declared-source.md). |
| 0010: latest by default | Restated as [0020](0020-tools-and-harnesses-track-their-latest-release.md). |
| 0011: skills from the skills CLI | Restated as [0021](0021-outside-skills-are-installed-with-the-skills-cli.md), which [0035](0035-a-skills-cli-command-is-kept-to-the-folders-handspike-checked.md) supersedes. [ADR-0047](0047-the-core-owns-primitives-lanes-and-composition-never-policy.md) supersedes both 0035 and [0036](0036-outside-skills-and-harness-plugins-come-from-a-pinned-commit.md). |
| 0012: workspaces are declared clones | Restated as [0022](0022-a-workspace-is-a-declared-clone-whose-mise-config-handspike-trusts.md). |
| 0013: agent rules and skills live in `agents/` | Restated as [0023](0023-rules-and-skills-live-in-agents-and-target-by-front-matter.md). |
| 0014: config files and git config | Restated as [0024](0024-config-files-come-from-files-and-git-config-is-set-by-key.md). |
| 0015: creating workspaces | Restated as [0025](0025-new-workspaces-bootstrap-from-owners-and-copier-templates.md). |
| 0016: workspaces are T3 Code projects | Restated as [0026](0026-declared-workspaces-are-t3-code-projects.md). |
| 0017: repo skills are marked and removed | Restated as [0027](0027-handspike-marks-the-skills-it-installs-and-removes-them-once-undeclared.md). |

Comments and messages in the copied code cite these handspike numbers, not `hq`'s.

## Where the copied code differs from these records

The copied code still behaves as `hq` did in these places. Each record below is `proposed`, so the difference is a warning, not an error, until the code is rebuilt to the record. The last row names behavior no record covers.

| Record | What the copied code does instead |
|---|---|
| [0001](0001-one-hub-and-an-agent-on-every-node.md), [0014](0014-the-cli-is-a-remote-control-for-the-hub.md) | The Hub's own command line, `handspike-hub node plan` and `node apply`, runs on the Hub's machine: `node plan` prints a Node's plan and pushes nothing, and `node apply` asks, hands the apply to the serving Hub, which pushes the plan to the Node's Agent over the Agent connection, and follows the run. The CLI's `plan` and `apply` are requests to the Hub for its own Node ([0046](0046-a-cli-request-acts-on-its-own-node-and-apply-pushes-the-plan-it-showed.md)). |
| [0057](0057-the-hub-applies-the-fleet-configuration-as-it-stands-and-logs-each-change.md) | The Hub records each pushed run and each operation's status, but not the changes the run's plan showed, so the activity audit log does not yet say what a run changed. |
| [0010](0010-the-hub-pairs-an-agent-over-ssh.md), [0033](0033-the-hub-makes-a-machine-a-node-over-ssh.md) | The Hub's `node adopt` makes a machine a Node over SSH, but reads the machine from a declaration file, not from the Fleet configuration, and takes the bootstrap password on standard input, not from the secret store ([0009](0009-the-hub-holds-secrets-and-extensions-declare-them.md)). By default it logs in as the declared account, adds the Hub's key among that account's keys, and places and pairs the Agent there with no root, approving the Agent's pairing request itself ([0053](0053-an-operator-approves-an-agents-pairing-request.md)). During adoption the opt-in server pattern creates only the Hub's own account and authorizes only the Hub's key there, gives the Agent's account no sudo rules, and stops when any sudo rule lets that account run a command without a password. It installs no CLI. It joins no tailnet. The Agent and the CLI reach the Hub only over TLS, verified by its trust anchor, at the HTTPS origin the declaration's `hub_url` names. The Hub calls the Agent only over the Agent connection ([0054](0054-the-hub-calls-an-agent-only-over-the-agent-connection.md)), and the Agent's listener serves only health on the loopback address; nothing locks a machine down. Nothing rotates the Hub's key or changes a pinned host key. A separate [server access recipe](../server-access.md) lets the Hub manage additional accounts and device keys with explicit approval. Its SSH route does not grant reinstall authority. An operator can also pair a Node with no SSH from the Hub, by running the Agent's `pair` on the machine and `node approve` on the Hub ([how to pair a Node](../pairing.md)); the Agent then listens on the loopback, `127.0.0.1:7421`, by default, and serves only health there. |
| [0031](0031-the-hub-plans-and-pushes-runs-of-operations.md), [0044](0044-the-hub-pushes-a-run-in-one-call-and-the-agent-logs-each-status.md) | The Hub plans for a Node from its Fleet configuration checkout (`--fleet`), the state the Node's Agent reported, and the formulas it holds. `handspike-hub node plan` prints the plan and changes nothing; `node apply` asks, pushes the plan with `pushRun` under one push lock for each Node, and follows the run until it ends. The Hub records a Node as behind before it records a run, and the finisher of a Hub started with `--fleet` finishes the apply at a Node's report: it clears the Node when nothing is left to do, and otherwise pushes again, without any attended operation, at a report heard half the Node's check-in interval or more after the Hub recorded the end of the Node's latest run, a lost run's included. It reads those ends from its own run records, never from the report. When only held operations remain, the Hub pushes nothing and marks the Node as held. During the wait after a run ends, the Hub marks the Node as held with `needsSudo` when authorization is missing and as incomplete otherwise. Then `node apply` exits non-zero whenever it leaves the Node behind with operations held, whether it pushed nothing or the run it pushed completed. The Hub makes no plan while a capture source's latest capture failed. An apply starts from `node apply` or from the CLI's `apply` request ([0046](0046-a-cli-request-acts-on-its-own-node-and-apply-pushes-the-plan-it-showed.md)), and releases do not exist, so nothing plans a release made during a run. The Hub never plans the `handspike.binary` item. A network barrier holds a pushed run until the Hub verifies a new Agent connection and any managed SSH login ([0056](0056-network-recovery.md)). A failed check leaves the Node on hold until fresh verification and explicit approval of a new plan. The Hub carries out a run over SSH for adoption, approved account and key changes and the update steps' reinstall, and never mixes its own operations with an Agent's in one run, the Hub redacts no pushed run's detail again, and no run is pinned to a formula bundle. No operation is marked as a declared action, so the Hub records the outcome of every interrupted or lost operation that was working as unknown. |
| [0032](0032-operations-are-carried-out-by-formulas.md) | Every operation an Agent carries out is carried out by one of handspike's built-in formulas in `packages/engine/src/formulas`, through the local executor. The formula interface is not yet a published contract versioned with the API. A fleet cannot add its own formulas, and the Hub bundles none, so an Agent's report names only the built-in formulas and no bundle. The Agent runs as the managed account. In an authorized run, individual commands may use sudo and a step marked `root` runs as root. Its check can still run as the managed account ([0050](0050-authorize-sudo-for-one-apply-run.md)). Adoption, `node access` and the update steps' reinstall run formulas through the Hub's SSH executor as the account each operation names; the ordinary Agent planner never assigns that executor. Only an Agent keeps the desired state an operation reached and re-checks it for drift; the Hub keeps none for the operations it carries out over SSH. When an Agent no longer holds the formula version that reached a thing, it reports the thing as unchecked, and the Hub plans it again only in a plan an operator asks for. The formulas the core retired are named in `packages/engine/src/formulas/index.ts`; a thing one of them reached is reported as lost coverage, not drift. Formulas sit apart from their planners, not with them in a provider, and no skill teaches operators to write them. |
| [0003](0003-observed-state-and-history-live-in-the-hubs-database.md) | The Agent's reports fill the Hub's database ([ADR-0043](0043-the-agent-reports-its-state-shift-log-and-the-hub-answers-with-what-it-holds.md)), and the Hub plans a Node's changes from that state, from a plan an operator asks for or at a report from a Node that is behind. It makes no plan from a state that lacks a capture source's result, cannot be read, or holds a failed capture. No Hub request shows a Node's history: `state` shows only its last report, each capture source's outcome, whether it is behind, its latest runs, and its latest drift snapshot. |
| [0005](0005-tags-are-the-only-grouping.md) | The Hub composes [Fleet, OS, tag and Node scopes](../fleet-configuration.md) when planning a Node. Validation before release and Satellite configuration are still pending. |
| [0015](0015-grants-set-what-a-node-may-ask.md) | The Hub checks [scoped grants](../fleet-configuration.md#grant-apply) on each apply request. Only `apply` exists. Managing the Fleet configuration remains unavailable. |
| [0009](0009-the-hub-holds-secrets-and-extensions-declare-them.md) | The store holds only the Hub credentials and the Hub's trust anchor ([0052](0052-the-hubs-store-encrypts-its-entries-under-a-key-file.md)). Nothing a layer declares can name a secret yet, the Hub generates none and delivers none to a Node, and `doctor` reports none as missing. |
| [0013](0013-handspike-holds-only-what-it-wrote-in-shared-files.md) | Every file from `files/` is owned whole, even one another program also writes. An entry the other program writes there is lost at the next apply. |
| [0037](0037-a-pinned-version-moves-only-through-a-released-change.md) | No request pins a version or moves a pin, and nothing lists outdated pins. |
| [0040](0040-the-hub-brings-every-agent-and-cli-to-its-version.md) | Every package is at version `0.0.0`. The Hub refuses a request without a valid `Handspike-Version` header, or from a caller outside its window, with 426, and answers health without the header. The Hub's update steps place the CLI at `~/.local/bin/handspike`, beside the Agent's binary: the update call with the Agent or alone, and the reinstall through `handspike.binary`; `node adopt` installs no CLI, and the Hub never plans the `handspike.binary` item for a Node. A formula bundle is not built yet. When an Agent no longer holds the formula version that reached a thing, it keeps a marker reported as unchecked with the reason `formula-version-lost`, and the Hub plans the thing again only in a plan an operator asks for, never in a finish a report starts; the Hub keeps no desired state for what it carries out over SSH. A kept store the Agent moves aside on its own, because it cannot read it or a newer version wrote it, leaves the Agent keeping nothing, which reaches the Hub as an empty drift snapshot, and the Hub does not plan those things again. |
| [0043](0043-the-agent-reports-its-state-shift-log-and-the-hub-answers-with-what-it-holds.md) | The Hub names a Node's capture scope in its answer to a report only when it starts with `--fleet` (or `HANDSPIKE_HUB_FLEET`), its checkout of the Fleet configuration; the Agent keeps the files of the scope it is given and captures with them, and without one reads no declared file. The Hub names a fixed `workspaceRoot` in every scope for older Agents, which this Agent ignores. The Hub keeps each Node's home folder and platform with its last report, and the Hub's plan reads it. A report names the version of the file `handspike` beside the Agent's binary, which the Agent reads at start and at each check-in. Nothing computes whether a Node is silent: the Hub keeps each Node's last report time and interval, from which it can be told, and no Hub request shows a Node's history or gaps; they are only in the Hub's database. The CLI's `state` shows the Node's last report and its latest drift snapshot, with the things whose formula was retired under `drift.retired`. The Agent captures files, shared keys, script checks and, on macOS, [Homebrew packages](../packages.md). A report the Hub cannot read, answered 400 as malformed or 413 as too large, names no last entry. |
| [0045](0045-the-hubs-ssh-executor-runs-the-local-executor-on-the-far-machine.md) | No command can give a private key file as the bootstrap credential, though the SSH transport accepts one. The bootstrap credential is a password, which reaches `node adopt` and `node inspect` on standard input, not from the secret store. The Hub keeps it in memory from there on, as the record sets. |
| No record (`hq`'s 0008) | A Node's file still carries `access` and `lifecycle`. Nothing acts on them. |
