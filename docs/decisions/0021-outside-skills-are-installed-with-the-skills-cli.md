---
type: adr
title: "ADR-0021 - Outside skills are installed with the skills CLI"
description: "Skills from outside the Fleet configuration are declared by name and source and installed with the skills CLI, whose lock file is the record of what is installed."
status: accepted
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
- **Updates.** Capture runs `skills check -g`. When a declared skill has an update, the plan lists one, and apply runs `skills update <name>… -g -y` naming only the declared skills. Updating the declared skills must leave the others as they are, so a skill nothing declares, which this record calls unmanaged, is not updated, and an update of one is ignored.
- **Where skills land.** When the harnesses an install names use different project skills folders, the CLI keeps one shared copy at `~/.agents/skills/<name>`, and each harness reads it directly or through a link the CLI makes in the harness's skills folder. When they use one, as a single harness does, the CLI copies instead: it writes a real folder where each harness reads, and makes no shared copy for a harness that does not read `~/.agents/skills`. The CLI removes a folder before it writes one there, so handspike backs up each folder an install can write first.

Skills written in the Fleet configuration are installed by handspike itself, not by the CLI ([ADR-0023](0023-rules-and-skills-live-in-agents-and-target-by-front-matter.md)). Such a skill replaces a CLI skill of the same name: the plan shows a conversion, and apply runs `skills remove <name> -g -y`, naming with `-a` each harness handspike knows, before installing handspike's copy. When the same name is declared both ways, the plan reports both declarations and asks to keep one, and installs only handspike's copy.

## Consequences

- A skill runs with its harness's full permissions. Read a skill before declaring it.

## Changelog

- 2026-11-26: Addendum. The copied code this record binds moved when the repository split into the Hub, the Agent, and the CLI: the CLI keeps its commands in `apps/handspike`, and the rest is in `packages/engine`.
- 2026-11-28: Updates name the declared skills. `skills update -g -y` with no names updated every skill in the CLI's lock, including the ones nothing declares.
- 2026-11-28: A conversion's removal names the harnesses. `skills remove <name> -g -y` with no `-a` cleared the folder of that name under every agent the CLI knows, including ones handspike does not manage.
- 2026-11-28: Where skills land. The CLI makes the shared copy only when the harnesses an install names use different folders; for one harness that does not read `~/.agents/skills`, its copy is a real folder in that harness's own skills folder.
