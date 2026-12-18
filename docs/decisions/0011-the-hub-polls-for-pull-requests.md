---
type: adr
title: "ADR-0011 - The pull-request route is optional, and the Hub polls for it"
description: "Managing the Fleet configuration through pull requests is optional. When used, the Hub polls the git host, reports the plan as a required check, and exposes no public endpoint."
status: superseded
superseded_by: ADR-0057
created: 2026-11-24
modified: 2026-12-17
---
# ADR-0011 - The pull-request route is optional, and the Hub polls for it

## Context

[ADR-0002](0002-handspike-acts-only-on-upstream-configuration.md) allows a change to reach upstream through a pull request. For the plan to gate the merge, the Hub must learn about pull requests and report back. The Hub reaches every Node and holds every secret, so it is the last machine that should accept connections from the internet.

## Decision

The pull-request route is optional. Everything it does is also possible from the CLI, and releasing never requires a git host.

When the route is used, the Hub polls the git host for open pull requests and for new commits on the managed branch. It exposes no public endpoint.

- A branch rule requires handspike's plan check, so a pull request cannot merge until the Hub reports. The check is tied to the head commit, so each push needs its own plan.
- The Hub reports through a check: a summary of the plan, annotations on the configuration lines that failed validation, and a comment for the result of the apply.
- After a merge, the next poll sees the new commit and applies it.
- The Hub plans only pull requests from allowlisted authors, because planning can run code from the change.

## Considered options

- **A webhook delivered through a tunnel.** It reacts at once. It puts an internet-facing endpoint on the Hub and still needs a poll to recover missed deliveries.

## Consequences

- A check moves after one polling interval, not at once.
- The git host's control for re-running a check is announced only by webhook, so a re-plan comes from a new push or from handspike directly.
- A pull request should be up to date with the managed branch before merging, so that a passing plan describes what will be upstream.

## Changelog
- 2026-12-17: Superseded by [ADR-0057](0057-the-hub-applies-the-fleet-configuration-as-it-stands-and-logs-each-change.md). There is no pull-request route, and handspike does not require git.
