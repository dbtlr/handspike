---
type: adr
title: "ADR-0049 - Inspect before adoption and refresh inventory after pairing"
description: "The Hub inspects a machine over SSH without installing anything. A paired Agent keeps the Hub's inventory current. A missing observation holds only the work that requires it."
status: proposed
created: 2026-12-13
modified: 2026-12-17
---

# ADR-0049 - Inspect before adoption and refresh inventory after pairing

## Context

An operator needs to see what a machine already has before writing its Fleet configuration. A recipe can require facts about a tool that handspike does not recognize. A failed read of an applications folder says nothing about the need to install a tool or the ability to apply an unrelated file.

## Decision

**Inspect as the login account before changing the machine.** `handspike-hub node inspect --declaration <file>` accepts the SSH address, optional port, host keys and bootstrap login from an adoption declaration, without requiring a Node identity, Agent build, Hub URL or Fleet checkout. A full adoption declaration works too. The Hub returns a JSON inventory directly to the operator. Standalone inspection makes no pairing or inventory record. It keeps the ordinary SSH host key pin on the Hub ([ADR-0045](0045-the-hubs-ssh-executor-runs-the-local-executor-on-the-far-machine.md)). Adoption ([ADR-0033](0033-the-hub-makes-a-machine-a-node-over-ssh.md)) runs the same inspection automatically before its first remote change and includes the result in its answer.

This extends the fixed programs of ADR-0045 with one read-only inspection program. It installs nothing, uses no elevation and runs no recipe shell text. It reads names and metadata without opening the discovered files for content or running each program to identify it. Only built-in checks can ask known system tools about their capabilities. A recipe selects checks as data. Operator-supplied Bash still belongs to a script step after adoption ([ADR-0047](0047-the-core-owns-primitives-lanes-and-composition-never-policy.md)).

**Report what the account can see.** Identify the account and its groups, platform and version, CPU and architecture, memory, mounted disk capacity and space available, and access to relevant locations. List executable files on the account's PATH, including unfamiliar names and duplicate names at different paths, and inventory common system and user install locations, including application bundles on macOS. Identify the locations checked and mark gaps. Keep evidence of Git, Xcode Command Line Tools and Homebrew separate from the general listing. A name alone cannot prove a working installation. The calling Orchestrator gets the list even when no recipe recognizes its entries. Exclude credentials, environment dumps and file contents.

A check can establish a positive or negative answer, or report that no answer is available. An unreadable location, a check that failed and a result exceeding a limit must never establish absence. Keep incomplete results visible. When inspection itself cannot run, report failure. Adoption reports that failure and proceeds if its own prerequisites hold. A failed SSH connection retains its usual refusal.

**Keep one dated inventory for the current pairing.** A paired Agent inspects as its own account at scheduled check-ins, including startup. This can differ from the bootstrap account. Keep the Agent’s collection time beside the Hub’s authoritative receipt time. Order publications for a pairing independently of either wall clock so an older check cannot overwrite a later one after a clock correction. Its results replace the Hub's current observations, even when the values have not changed. The Hub keeps the last successful value and date of an inconclusive check separately for reference. A new pairing starts without the previous pairing's inventory. A failed refresh never turns the last successful inventory into a fresh one.

`handspike-hub node inventory <node>` reads the stored result without contacting the Node. It works offline and says when there is no inventory. With `--refresh` the Hub asks the paired Agent for a new inspection and reports a failure to obtain one, including when the Node's Agent connection is not open for calls or no Hub is serving. The option neither waits for a scheduled check-in nor starts an apply.

Inventory is kept outside Node state, alongside the state-shift log ([ADR-0043](0043-the-agent-reports-its-state-shift-log-and-the-hub-answers-with-what-it-holds.md)). It has no replay history. The Agent posts the snapshot to the Hub at `POST /api/v1/inventory`. The Hub can request a fresh publication with the inventory call on the Agent connection ([ADR-0054](0054-the-hub-calls-an-agent-only-over-the-agent-connection.md)). Each uses the version and credential checks of its direction. Only the Agent can publish for its own Node and only its Hub can request a refresh. Bound the calls and snapshot independently of ordinary reports. Do not truncate a list silently or let a late result replace a newer one. Failure to publish leaves ordinary check-ins working.

**Recipes declare the observations they need.** A script step in `scripts.yaml` can name `needsFacts`, a list of built-in facts or checks for a program or writable directory. The Hub includes selected checks in the Agent's capture scope. Standalone inspection and adoption can name the same checks in the declaration. Check names describe facts, never commands. A new or changed check needs a matching answer.

An unknown or missing answer holds that step and its dependents in the plan. A known negative answer allows the step's own check and installer to run. A fact grants no permission and makes no change by itself. An unrelated change can proceed. Historical values cannot release a hold. This rule concerns only inventory. Failure of any capture source still refuses planning under [ADR-0031](0031-the-hub-plans-and-pushes-runs-of-operations.md). Existing plan approval, grants and catch-up rules still apply.

**Only a paired Agent checks existing sudo permissions.** The capture scope may also carry the distinct public command paths and literal argument lists of `passwordlessSudo` declarations ([ADR-0050](0050-authorize-sudo-for-one-apply-run.md)). These checks ask the system sudo to list rules as the managed account. Neither SSH inspection nor pairing performs them. An Agent that ignores the optional field supplies no evidence.

For each check the Agent publishes only an outcome under the SHA-256 of the JSON array of the path followed by each argument. Preserve argument boundaries and order. The outcomes are `allowed`, `denied`, `password-required` and `unknown`. A failed inspection, absent entry or changed declaration gives the planner no current answer. Only a current `allowed` can satisfy this prerequisite. Do not carry old permission evidence forward.

An explicit inventory refresh also asks a supporting Agent with a package selection to refresh package availability. The inventory still has its own sequence. Package evidence travels in the ordinary report, and the Agent waits for the Hub to hold it before answering success. A failed capture or delivery can therefore fail the request even when the inspection was published. Scheduled inventory publication remains separate.

## Considered options

- Discover only after pairing. An operator would have to adopt before deciding how to configure the machine.
- Run arbitrary Bash before pairing. A purported check could change the machine during read-only inspection.
- Log the whole inventory as one ordinary capture source. A large inventory could exceed the entry limit and block even unrelated changes. Unchanged values would also conceal the time of the last successful inspection.

## Consequences

Inspection gives recipes facts to plan from. Setup, package policy and one-off SSH sessions remain separate. The report describes the account and environment at collection time. An installer must still verify its prerequisites when it runs.

## Changelog

- 2026-12-14: `node inspect` takes the bootstrap password on standard input, and refuses a declaration that holds `bootstrap.password` ([ADR-0053](0053-an-operator-approves-an-agents-pairing-request.md)).
- 2026-12-14: The Hub asks for a refresh with the inventory call on the Agent connection, and `node inventory --refresh` hands that ask to the serving Hub ([ADR-0054](0054-the-hub-calls-an-agent-only-over-the-agent-connection.md)).
- 2026-12-15: Refresh package observations on explicit inspection requests.
- 2026-12-17: Record command-specific passwordless sudo evidence from the paired Agent.
