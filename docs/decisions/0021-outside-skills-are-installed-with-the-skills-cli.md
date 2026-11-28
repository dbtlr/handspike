---
type: adr
title: "ADR-0021 - Outside skills are installed with the skills CLI"
description: "Skills from outside the Fleet configuration are declared by name and source and installed with the skills CLI, whose lock file is the record of what is installed."
status: superseded
superseded_by: ADR-0035
created: 2026-11-25
modified: 2026-11-28
---
# ADR-0021 - Outside skills are installed with the skills CLI

## Context

Skills are pulled from the wider ecosystem, and an operator needs to know which Nodes have which. The skills CLI (`vercel-labs/skills`) already resolves sources, installs into each harness, and records what it installed. Carried over from `hq`, whose code `apps/handspike` holds.

## Decision

Handspike drives the skills CLI rather than reimplementing it ([ADR-0017](0017-handspike-drives-native-tools.md)). The `skills` declaration lists the outside skills a Node gets:

```yaml
install:
  - name: grilling
    source: https://github.com/example/skills   # anything `skills add` accepts
    harnesses: [claude]                          # optional; default: every harness the Node lists
```

- **The CLI is a managed tool.** When any skill is declared, handspike adds `npm:skills` to the Node's mise tools at `latest` ([ADR-0020](0020-tools-and-harnesses-track-their-latest-release.md)). Apply runs `skills add <source> --skill <name> -g -a <agent>… -y` through mise, with each harness's `--agent` name from its provider ([ADR-0018](0018-each-harness-is-one-provider.md)).
- **Telemetry is off.** Every run sets `DISABLE_TELEMETRY=1` and `DO_NOT_TRACK=1`, so declaring a skill does not report it.
- **The lock is the record.** Capture reads the CLI's lock file, `~/.agents/.skill-lock.json`, and keeps each skill's source, path, and folder hash, dropping its timestamps. A skill in the lock that nothing declares is unmanaged, so one added by hand shows up in the plan.
- **Updates.** Capture runs `skills check -g`. When a source has moved on and any skill is declared, the plan lists an update and apply runs `skills update -g -y`. That command updates every skill in the CLI's lock, including the ones this record calls unmanaged.
- **Where skills land.** The CLI's own copy is `~/.agents/skills/<name>`. Each harness reads it directly or through a link the CLI makes in the harness's skills folder.

Skills written in the Fleet configuration are installed by handspike itself, not by the CLI ([ADR-0023](0023-rules-and-skills-live-in-agents-and-target-by-front-matter.md)). Such a skill replaces a CLI skill of the same name: the plan shows a conversion, and apply runs `skills remove <name> -g -y` before installing handspike's copy. When the same name is declared both ways, the plan reports both declarations and asks to keep one, and installs only handspike's copy.

## Consequences

- A skill runs with its harness's full permissions. Read a skill before declaring it.

## Changelog

- 2026-11-26: Addendum. The copied code this record binds moved when the repository split into the Hub, the Agent, and the CLI: the CLI keeps its commands in `apps/handspike`, and the rest is in `packages/engine`.
- 2026-11-28: Superseded by [ADR-0035](0035-a-skills-cli-command-is-kept-to-the-folders-handspike-checked.md). Checked against the skills CLI itself, `skills update -g -y` and `skills remove <name> -g -y` change folders that no declaration names, and `skills add` removes a folder before it writes it. ADR-0035 keeps the declaration and the lock, installs or removes a skill only on folders handspike has checked and backed up, and updates the declared skills by name.
