---
type: adr
title: "ADR-0046 - A CLI request acts on its own Node, and apply pushes only the plan it showed"
description: "The CLI asks the Hub for a plan, an apply, a run, and a state summary, each for the Node whose credential it presents and no other. Apply needs the apply grant, which a Node's file under fleet/hosts declares until scopes exist; the others only read the caller's own Node and need none. A plan carries a digest, and an apply that names it pushes only when the plan the Hub makes again has the same digest. The CLI follows a run by reading it, and stopping does not stop the run."
status: accepted
created: 2026-12-08
modified: 2026-12-17
---

# ADR-0046 - A CLI request acts on its own Node, and apply pushes only the plan it showed

## Context

The CLI sends requests to the Hub and does no work itself ([ADR-0014](0014-the-cli-is-a-remote-control-for-the-hub.md)). Each request carries the CLI credential of one Node ([ADR-0042](0042-bearer-credentials-and-the-hub-pairs-and-revokes-a-node.md)), and the Hub checks it against that Node's grants ([ADR-0015](0015-grants-set-what-a-node-may-ask.md)). The Hub plans a Node's change from its Fleet configuration and the Node's reported state, and pushes it as a run ([ADR-0031](0031-the-hub-plans-and-pushes-runs-of-operations.md), [ADR-0044](0044-the-hub-pushes-a-run-in-one-call-and-the-agent-logs-each-status.md)).

The first requests are the ones an operator needs to change the Node they are on: see the plan, apply it, follow the run, and read where the Node stands. Four things are left open. Grants are declared at a scope ([ADR-0005](0005-tags-are-the-only-grouping.md)), and scopes do not exist yet. An operator approves a plan in one request and applies it in another, while the Node's state and the Hub's checkout can change between the two. A run takes minutes, longer than a request should stay open. And an AI operator reaches the same requests over MCP, where nobody answers a question.

## Decision

**Four requests, each for the caller's own Node.** The Hub serves them under `/api/v1`, behind the version check of [ADR-0040](0040-the-hub-brings-every-agent-and-cli-to-its-version.md) and the credential check of [ADR-0042](0042-bearer-credentials-and-the-hub-pairs-and-revokes-a-node.md), to a CLI credential only. To an Agent credential they do not exist, as the report route does not exist to a CLI.

| Request | What it does | Grant |
|---|---|---|
| `POST /api/v1/plan` | Plans the Node's change and answers the plan, without changing anything. | none |
| `POST /api/v1/apply` | Plans again, and pushes the plan when its digest matches the one sent. | `apply` |
| `GET /api/v1/runs/<run>` | Answers one run of the Node and each operation's status. | none |
| `GET /api/v1/state` | Answers what the Hub holds about the Node. | none |

No request names a Node. Each acts on the Node the credential belongs to, so a Node can only plan for, apply to, and read itself. A run of another Node is answered as a run that does not exist. Fleet-wide work waits for the grant to manage the Fleet configuration ([ADR-0015](0015-grants-set-what-a-node-may-ask.md)). To an Agent credential, each request is answered 404, as a path that does not exist.

**A request that only reads the caller's own Node needs no grant.** `plan`, the run read, and `state` change nothing and answer only about the Node that sent them, so a Node with no grant can send them, as it can read its own state ([ADR-0015](0015-grants-set-what-a-node-may-ask.md)). A request that changes anything needs a grant name.

**A Node's grants are a list in its file under `fleet/hosts`,** until scopes exist. Each name comes from a closed set that the Hub knows, and a name outside it makes the Fleet configuration fail to read, as any other invalid declaration does. The set is `apply`. The Hub reads the grants from its checkout as it stands at each request, as it plans from it, so a grant removed from the checkout is refused at the next request, without a restart. A Node the checkout does not declare holds no grant. A Hub started without a checkout, or whose checkout cannot be read, makes no plan, so it answers `plan` and `apply` that it has no Fleet configuration, before any grant check, and still answers runs and state.

**A missing grant is one answer.** The Hub answers HTTP 403 with the body `{"code":"not_granted","grant":"<name>"}`. The caller already proved which Node it is, so the answer names the grant to declare. The checks run in order: version (426), credential (401), grant (403).

**A plan carries a digest.** The plan answer gives the plan as the Hub's own `node plan` shows it: the changes, the operations to send with their descriptions, the operations held back and why, and the state it was made from. It never gives an operation's inputs, which can hold secret values. It adds `digest`: the SHA-256, in lowercase hexadecimal, of the canonical JSON ([ADR-0043](0043-the-agent-reports-its-state-shift-log-and-the-hub-answers-with-what-it-holds.md)) of what the push would carry and what it would leave out: the Node, the state the plan was made from, whether the operator intends to supply sudo authorization, each operation to send in run order with its inputs and execution choices, and each operation held back with its reason. Changing the authorization choice changes the digest even when the same operations would run. The digest excludes the time of planning, the password and anything derived from the password ([ADR-0050](0050-authorize-sudo-for-one-apply-run.md)). It goes only to the Node whose operations it covers, whose Agent receives those inputs in the push.

**Apply pushes only the plan the operator saw.** An apply request may name the digest of a plan an earlier answer gave. The Hub plans again from the Node's state and its checkout as they are now. When the request names a digest and the new plan's differs, it pushes nothing, changes nothing about the Node, and answers that the plan changed, with the new plan, so the CLI can show it and ask again. When it matches, or the request names none, the Hub applies the plan as [ADR-0031](0031-the-hub-plans-and-pushes-runs-of-operations.md) sets, under the Node's push lock, and answers how the apply ended: nothing to do, everything held back, pushed, or not pushed and why. A pushed answer names the run. The push is the Hub's: a caller that goes away mid-request does not withdraw it.

The digest holds only the push the apply request makes. When that run leaves the Node behind, the Hub finishes the apply as [ADR-0031](0031-the-hub-plans-and-pushes-runs-of-operations.md) sets, from a plan it makes afresh at a later report, which can differ from the plan the operator saw, as a change to the checkout during the run would make it.

A plan the Hub refuses to make is an answer, not an error: `plan` and `apply` answer it with the refusal, as `node plan` prints it.

**The CLI follows a run by reading it.** After a pushed apply, the CLI reads the run about once a second and shows each operation's status as it changes, until the run ends. Stopping the CLI stops only the reading: the run goes on, and the Hub finishes the apply on its own as [ADR-0031](0031-the-hub-plans-and-pushes-runs-of-operations.md) sets. A run's answer holds each operation's status and its detail, never its inputs.

**State is the Hub's summary of the Node.** It answers when the Hub last heard from the Node and what the report named, each provider's latest capture outcome, whether the Node is behind and why, its latest runs with how each ended, and its latest drift snapshot ([ADR-0043](0043-the-agent-reports-its-state-shift-log-and-the-hub-answers-with-what-it-holds.md)). `state` given a run answers that run, through the run read. It does not give the observed contents of the Node's state: reading them is a later request.

**Each answer grows only by adding fields,** and a reader ignores a field it does not know, as [ADR-0040](0040-the-hub-brings-every-agent-and-cli-to-its-version.md) sets for the API.

**The CLI asks before it pushes.** `apply` shows the plan and asks, unless the operator passes `--yes`; then it sends the digest of the plan it showed. With `--yes` it plans and applies one after the other, and the digest still holds the push to the plan it made, which nobody saw. `apply` also takes the digest of a plan shown earlier, and then pushes only that plan. The CLI serves `plan`, `apply`, and `state` over MCP as well ([ADR-0014](0014-the-cli-is-a-remote-control-for-the-hub.md)), and through them every request of this record: `state` given a run reads it. There nobody answers the question, so `apply` without `yes` answers the plan with its digest and pushes nothing, and `apply` with `yes` answers as soon as the run is pushed, naming it, for the caller to follow through `state`. An AI operator that passes the digest it was shown pushes only that plan.

**The CLI reads its credential from one place:** `credential.json` in `.local/state/handspike` under the managed account's home folder, which the Agent's `pair` writes ([ADR-0042](0042-bearer-credentials-and-the-hub-pairs-and-revokes-a-node.md)). Neither reads `XDG_STATE_HOME`, because pairing runs over SSH in a shell that does not read the startup files where an operator sets it, so the two would disagree. The CLI sends the credential only to the Hub origin the file names.

**The Hub's own `node plan` and `node apply` stay.** They are for an operator on the Hub's machine, who holds its database, and they reach any paired Node. They call the same functions of the Hub as the requests, without a grant check, so the work has one path.

**The plan shows delegated permission.** Plan and apply cover the whole replacement list, its effective version selectors, release delays, cask choices, apt elevation and check interval. The operation inputs participate in the plan digest. The normal apply grant and confirmation rules cover this operation. Merely requesting a plan or refreshing inventory gives the Agent no permission.

## Considered options

- **Apply sends back only the state the plan was made from,** as the Hub's `node apply` checks it. A change to the Hub's checkout between the plan and the apply would push operations the operator never saw.
- **The Hub stores each plan under an identity, and apply names it.** It pushes exactly what was shown, but the Hub has to keep, expire, and clean up plans, and a stored plan can outlive the state it was made from.
- **One request plans and pushes.** An operator would approve nothing.
- **The apply answer streams each status as it changes.** One request stays open for the whole run, and a dropped connection needs the run read anyway to pick up again.
- **A long poll that waits for the next change.** It saves requests, for a wait mechanism nothing else in the Hub uses, while a run's operations take seconds to minutes.
- **Grants carried by roles as well as Nodes, or by tags now.** Both build an inheritance that scopes replace ([ADR-0005](0005-tags-are-the-only-grouping.md)).
- **The CLI reads `XDG_STATE_HOME` first and falls back to the home folder.** Two places can disagree, such as a stale file in one.
- **Remove `node plan` and `node apply` once the requests exist.** No one could apply to another Node until the grant to manage the Fleet configuration exists.

## Consequences

- An operator changes the Node they are on from its CLI, and a Node without the `apply` grant can still see its plan, its runs, and its state.
- A request cannot reach another Node, so a compromised Node's CLI can change only that Node, and only with its grant.
- An apply that names the digest of the plan it showed, and races a report or a change to the Hub's checkout, is refused and shown again, never pushed unseen. What the Hub pushes later to finish the apply is planned afresh.
- The CLI keeps no work of its own for these requests, and a person, a script, and an AI operator reach the same requests.
- The digest is a contract between the CLI and the Hub within the two minor versions the Hub serves: a Hub that changes what the digest covers refuses older plans as changed, which costs an operator one more question.

## Changelog

- 2026-12-08: State also answers the Node's latest drift snapshot, from [ADR-0043](0043-the-agent-reports-its-state-shift-log-and-the-hub-answers-with-what-it-holds.md).
- 2026-12-11: State names a capture source's outcome, under the field `providers` it had before, and the drift snapshot's things whose formula was retired, from [ADR-0043](0043-the-agent-reports-its-state-shift-log-and-the-hub-answers-with-what-it-holds.md).
- 2026-12-11: Accepted: the four requests, the grant check, the plan digest, and the CLI's and MCP's use of them are enforced by the code in `apps/hub/src/requests/` and `apps/handspike`.
- 2026-12-13: Bind the plan digest to the authorization choice and the execution choices of the operations under [ADR-0050](0050-authorize-sudo-for-one-apply-run.md).
- 2026-12-15: The Hub operator can also read the [activity audit log](../activity.md) with `handspike-hub node activity <node>`. Like an inventory read without refresh, it uses the Hub database directly. It adds no network request or grant. Both apply commands keep the same checks. A plan read or a rejected digest records no hold. An apply and its continuation record new, changed and cleared holds when they decide what to send.
- 2026-12-15: Include package permission and withdrawal in the reviewed plan.
- 2026-12-16: Recurring job approval is part of the plan digest and requires an explicitly supplied preview digest even with `--yes`. See [ADR-0055](0055-scheduled-jobs-and-occurrences.md).
- 2026-12-17: Network checks, the local identity choice and recovery proof enter the digest. Sending a network barrier or releasing a hold requires explicit digest approval and a supporting client, including for an empty release plan. See [ADR-0056](0056-network-recovery.md).
