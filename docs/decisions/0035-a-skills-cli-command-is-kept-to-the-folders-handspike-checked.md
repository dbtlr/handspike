---
type: adr
title: "ADR-0035 - Installing or removing a skills CLI skill is kept to the folders handspike checked and backed up"
description: "Outside skills are still declared by name and source and installed with the skills CLI. Handspike installs or removes one only when it can name every folder the command writes or removes, has checked each, and has backed each up. An update names the declared skills and is left to the CLI."
status: superseded
superseded_by: ADR-0047
created: 2026-11-28
modified: 2026-12-11
---
# ADR-0035 - Installing or removing a skills CLI skill is kept to the folders handspike checked and backed up

## Context

[ADR-0021](0021-outside-skills-are-installed-with-the-skills-cli.md) restated how `hq` installed outside skills with the skills CLI (`vercel-labs/skills`). Its commands became formulas ([ADR-0032](0032-operations-are-carried-out-by-formulas.md)), and a formula never guesses: a state it does not know fails with nothing changed. Checked against the CLI itself, version 1.9.0, three of the commands ADR-0021 names reach further than the declaration they serve:

- `skills remove <name> -g -y`, with no harness named, clears the folder of that name under every harness the CLI knows, including the ones handspike does not manage.
- `skills update -g -y` updates every skill in the CLI's lock. Given names, it updates only those, but still installs each for every harness it finds on the Node, and takes no list of harnesses.
- `skills add` removes each folder before it writes it. The CLI also matches a skill name loosely: it reads a run of spaces or `_` as `-` when it picks a skill, and keeps `_` in the folder it writes. So a command for one name can act on a folder of another.

In each case a folder that no declaration names can be replaced or removed, with no copy kept. This record supersedes ADR-0021. It keeps that record's declaration, the managed tool, the telemetry setting, and the lock as the record, and changes what apply runs. How skills are declared, pinned to harnesses or tags, and updated is to be revisited as a whole. This record is `proposed`: it states what the code does until then, and its details are free to change.

## Decision

Handspike drives the skills CLI rather than reimplementing it ([ADR-0017](0017-handspike-drives-native-tools.md)). The `skills` declaration lists the outside skills a Node gets:

```yaml
install:
  - name: grilling
    source: https://github.com/example/skills   # anything `skills add` accepts
    harnesses: [claude]                          # optional; default: every harness the Node lists
```

- **The CLI is a managed tool.** When any skill is declared, handspike adds `npm:skills` to the Node's mise tools at `latest` ([ADR-0020](0020-tools-and-harnesses-track-their-latest-release.md)), and runs the CLI through mise.
- **Telemetry is off.** Every run sets `DISABLE_TELEMETRY=1` and `DO_NOT_TRACK=1`, so declaring a skill does not report it.
- **The lock is the record.** Capture reads the CLI's lock file, `~/.agents/.skill-lock.json`, and keeps each skill's source, path, and folder hash, dropping its timestamps. A skill in the lock that nothing declares is unmanaged, so one added by hand shows up in the plan.

**The rule for installing and removing.** Handspike runs `skills add` or `skills remove` only when all three of these hold:

1. The command names its skill and its harnesses, so the folders it can write or remove are known before it runs.
2. Each of those folders is either absent or a copy handspike can account for: the CLI's own copy of the skill, or, for a removal, a copy handspike installed.
3. Each of those folders is backed up first.

Any other state is one the formula does not know, so the operation fails and nothing on the Node changes. The rule gives these cases:

- **Install.** Apply runs `skills add <source> --skill <name> -g -a <agent>… -y`, with each harness's `--agent` name from its provider ([ADR-0018](0018-each-harness-is-one-provider.md)). It first backs up the shared copy and the folder of each declared harness. A skill counts as installed when the CLI lists it from the declared source and each declared harness's folder holds the CLI's copy. A lock entry that names the source is not enough.
- **Where skills land.** When the harnesses an install names use different project skills folders, the CLI keeps one shared copy at `~/.agents/skills/<name>`, and each harness reads it directly or through a link the CLI makes in the harness's skills folder. When they use one, as a single harness does, the CLI copies: it writes a real folder where each harness reads, and makes no shared copy for a harness that does not read `~/.agents/skills`.
- **Names are exact.** A declared name must be the folder name the CLI writes: lower case, with no `_`, no run of `-`, and no leading or trailing `.` or `-`. A skill is refused while the shared folder, or any harness's own skills folder, holds a folder whose name the CLI could take for it, such as `foo_bar` for `foo-bar`.
- **Folders in their usual places.** When `CLAUDE_CONFIG_DIR`, `GROK_HOME`, or `XDG_CONFIG_HOME` moves a harness's folder, the CLI works in a folder handspike has not checked, so installing and removing are refused. The variables are read the way the CLI is run, through `mise exec`, because mise adds the ones its config files set.

**Updates name the declared skills.** Capture runs `skills check -g`. When a declared skill has a newer version upstream, the plan lists an update, and apply runs `skills update <name>… -g -y` with the declared skills. An update of a skill nothing declares is not shown and not applied. The rule above does not bind this command: the CLI decides which harnesses it updates a skill for. Handspike first backs up the copies of each outdated declared skill in the shared folder and in each harness's own skills folder, and refuses nothing.

Skills written in the Fleet configuration are installed by handspike itself, not by the CLI ([ADR-0023](0023-rules-and-skills-live-in-agents-and-target-by-front-matter.md)). Such a skill replaces a CLI skill of the same name: the plan shows a conversion, and apply runs `skills remove <name> -g -a <agent>… -y`, naming each harness handspike knows, before installing handspike's copy. It first backs up every folder that removal clears. The removal is refused when the CLI lists the skill for a harness handspike does not know, or lists the name with no lock entry and no folder of that name. When the same name is declared both ways, the plan reports both declarations and asks to keep one, and installs only handspike's copy.

## Considered options

- **`skills update -g -y`, as ADR-0021 had it.** It updates the skills this record calls unmanaged.
- **Reporting an update and not applying it, or applying it only when every copy handspike can see is the CLI's.** The first keeps the CLI from replacing any folder, and the second from replacing the ones handspike can see. Both take from the CLI a choice that is the CLI's to make, and the second fails on every run on a Node where the CLI lists a skill for a harness handspike does not know.
- **`skills remove <name> -g -y` with no harness named.** It clears folders under harnesses handspike does not manage.

## Consequences

- A skill runs with its harness's full permissions. Read a skill before declaring it.
- An update can install a declared skill for a harness it was not declared for, and replace a folder of its name there, since the CLI updates for every harness it finds. A copy in a folder handspike knows is backed up first; one elsewhere is not.
- A Node where the CLI lists a skill for a harness handspike does not know cannot have that skill replaced by one from the Fleet configuration until the CLI skill is removed by hand. The same holds for a Node that moves a harness's folder with one of the three variables: its CLI skills are not managed.
- The CLI is installed at `latest`, and the cases above were checked against version 1.9.0. A later release that writes or removes other folders is not caught until they are checked against it again.

## Gives way to

- [ADR-0036](0036-outside-skills-and-harness-plugins-come-from-a-pinned-commit.md). Outside skills come from a commit pinned in the Fleet configuration, which the Hub fetches, and no Node runs the skills CLI. This record states what the copied code does and binds it until ADR-0036's code lands; ADR-0036 then supersedes it.

## Changelog

- 2026-11-30: Added the `Gives way to` entry for [ADR-0036](0036-outside-skills-and-harness-plugins-come-from-a-pinned-commit.md).
- 2026-12-11: Superseded by [ADR-0047](0047-the-core-owns-primitives-lanes-and-composition-never-policy.md). The skills CLI is no longer driven by the core. The code this record describes behaves as it says until it is removed.
