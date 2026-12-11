---
type: adr
title: "ADR-0025 - New workspaces bootstrap from declared owners and Copier templates"
description: "A new workspace takes its GitHub owner, repository name, and required properties from a declared owner, and its first files from Copier templates. It is bootstrapped locally first and on GitHub last, and handspike never deletes a GitHub repository."
status: superseded
superseded_by: ADR-0047
created: 2026-11-25
modified: 2026-12-11
---
# ADR-0025 - New workspaces bootstrap from declared owners and Copier templates

## Context

A workspace that starts blank needs a GitHub owner, a repository name that follows that owner's convention, the organization's required repository properties, its first files, and a declaration in the Fleet configuration. Carried over from `hq`, whose code `apps/handspike` holds. [ADR-0006](0006-a-workspace-bootstraps-once-and-links-on-every-node.md) governs where and when bootstrap runs; this record states what bootstrapping a workspace consists of.

## Decision

- **Owners are declared.** The `repositories` declaration lists owners. Each has an optional `naming` rule (`{user}-{name}`, where `{user}` is the `gh` login), a default visibility, and values for repository properties. `default` names the owner used when none is given. The owner `none` is always available and has no GitHub repository.
- **GitHub decides which properties exist; the owner supplies their values.** Handspike reads the organization's property schema with `gh api`. Every required property is a question whose default is the owner's value, or else GitHub's default.
- **The workspace name is the app name.** The folder is `<root>/<name>`, and the repository name is the owner's `naming` rule applied to it.
- **Templates are Copier templates** ([ADR-0017](0017-handspike-drives-native-tools.md)), declared by name and source in the `templates` declaration. A `common` template renders first, then one stack template. Handspike passes in the values it knows, and Copier owns everything inside a template. Templates are the Fleet configuration's own, so handspike runs Copier with `--trust` and `--overwrite`, and a stack template's file replaces `common`'s.
- **No answers file.** Templates write no Copier answers file, so a workspace carries nothing from Copier and does not pull later template changes. Handspike records the templates it rendered in the workspace's `.git/handspike-templates`, which is never committed, and a rerun skips them.
- **Questions are data.** `workspace questions` takes the same arguments as `workspace new` and prints, as JSON, every question for the choices given so far, with its type, default, choices, and the flag that answers it. Every answer can be given as a flag. `workspace new` shows its plan and asks before acting, and `--yes` answers for an unattended run.
- **Local first, GitHub last.** Make the folder, run `git init`, render the templates, make the first commit, and declare the workspace with no remote. Then create the GitHub repository, set `origin`, push, and record the remote. A rerun finds the completed steps and continues.
- **GitHub is never cleaned up by handspike.** Handspike never deletes a GitHub repository, and refuses to push to one that is not already the workspace's `origin`.

**Adding an existing repository.** `workspace add <repo>` takes a GitHub repository, as a URL or `owner/repo`, and declares it. Its name is the repository name with the owner's naming rule undone; `--name` overrides it. A folder already cloned from that repository is adopted as it is. A name declared with another remote, or a folder with another origin, is refused. A repository whose owner is declared is trusted ([ADR-0022](0022-a-workspace-is-a-declared-clone-whose-mise-config-handspike-trusts.md)); one from any other owner is declared with `trust: false` unless `--trust` is given.

## Considered options

- **A template format of handspike's own.** It would rebuild Copier's questions, conditions, rendering, and tasks.
- **GitHub template repositories.** They have no variables and no scripts.
- **GitHub first.** Making the repository first reserves the name, and a later failure leaves a remote repository to clean up.

## Consequences

- The copied code runs `workspace new` and `workspace add` on the machine where they are invoked, declares every workspace at the fleet scope, and goes on to clone, set up mise, and add the T3 Code project there.

## Gives way to

- [ADR-0006](0006-a-workspace-bootstraps-once-and-links-on-every-node.md), which splits that work into a bootstrap on the Hub and a link on each Node.
- [ADR-0015](0015-grants-set-what-a-node-may-ask.md), which places a requested workspace only on the Node that asked.
- Under both, the rebuild must settle what the owner `none` means: a workspace with no GitHub repository has no remote for another Node to clone, and bootstrap no longer runs on the Node that holds the files. This record does not decide it.

## Changelog

- 2026-11-26: Addendum. The copied code this record binds moved when the repository split into the Hub, the Agent, and the CLI: the CLI keeps its commands in `apps/handspike`, and the rest is in `packages/engine`.
- 2026-12-11: Superseded by [ADR-0047](0047-the-core-owns-primitives-lanes-and-composition-never-policy.md). Bootstrapping a new workspace is a recipe or a pattern, not a built-in flow tied to one host and one template tool. The code this record describes behaves as it says until it is removed.
