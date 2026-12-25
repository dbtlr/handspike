# Agent skills and instructions files

Read this when a fleet gives its agent harnesses skills or standing instructions, such as `CLAUDE.md` and `AGENTS.md`, or limits a skill or a rule to one harness or to some Nodes.

Keep each skill in one folder on the Node and link it into the folders that the harnesses read. An outside skill comes from a Git checkout pinned to a commit. The fleet's own skills are [files](files.md). Install the harnesses and set their other settings as [the harness example](harnesses.md) shows.

## Place skills

`layers/base/recipes.yaml`:
```yaml
recipes:
  pinned-repository:
    inputs: [name, remote, commit]
    steps:
      checkout:
        inputs:
          DIR: ".local/share/fleet-skills/${name}"
          REMOTE: "${remote}"
          COMMIT: "${commit}"
        check: |
          test -e "$DIR/.git" || exit 1
          # Naming both folders keeps Git from using a repository that holds the home folder.
          export GIT_DIR="$PWD/$DIR/.git" GIT_WORK_TREE="$PWD/$DIR" GIT_OPTIONAL_LOCKS=0
          test "$(git rev-parse --verify --quiet HEAD 2>/dev/null)" = "$COMMIT" || exit 2
          # The account's own Git settings must not hide an edit, here or in apply.
          changes=$(git -c core.autocrlf=false status --porcelain --untracked-files=no) || exit 3
          test -z "$changes" || exit 2
        apply: |
          export GIT_DIR="$PWD/$DIR/.git" GIT_WORK_TREE="$PWD/$DIR" GIT_TERMINAL_PROMPT=0
          mkdir -p "$DIR" && git init --quiet || exit 3
          # With this limit Git keeps a download only when it is complete.
          git cat-file -e "$COMMIT^{commit}" 2>/dev/null ||
            git -c fetch.unpackLimit=1 fetch --quiet --depth 1 "$REMOTE" "$COMMIT" || exit 3
          # Nor may they change the files.
          git -c core.autocrlf=false -c core.ignoreStat=false checkout --quiet --force --detach "$COMMIT"
        down: |
          rm -rf -- "$DIR"
    expose:
      folder: {value: "~/.local/share/fleet-skills/${name}", requires: [checkout]}
  shared-skill:
    inputs: [skill, source, path]
    files:
      "~/.agents/skills/${skill}": {link: "${source}/${path}"}
      "~/.claude/skills/${skill}": {link: "${source}/${path}"}
  one-harness-skill:
    inputs: [skill, source, path, folder]
    files:
      "${folder}/${skill}": {link: "${source}/${path}"}
use:
  community:
    recipe: pinned-repository
    with:
      name: community
      remote: https://example.com/org/skills.git
      commit: 0123456789abcdef0123456789abcdef01234567
  review:
    recipe: shared-skill
    with: {skill: review, source: {ref: community.folder}, path: skills/review}
  release-notes:
    recipe: shared-skill
    with: {skill: release-notes, source: ~/.local/share/fleet-skills/own, path: release-notes}
  claude-commits:
    recipe: one-harness-skill
    with:
      skill: claude-commits
      source: ~/.local/share/fleet-skills/own
      path: claude-commits
      folder: ~/.claude/skills
```

`layers/tag-work/recipes.yaml`:
```yaml
use:
  incident:
    recipe: shared-skill
    with: {skill: incident, source: {ref: community.folder}, path: skills/incident}
```

`layers/base/files/.local/share/fleet-skills/own/release-notes/SKILL.md`:
```text
---
name: release-notes
description: Use when writing the release notes of a version.
---

Write one line per change. Follow [the style](references/style.md).
```

`layers/base/files/.local/share/fleet-skills/own/release-notes/references/style.md`:
```text
Start each line with a verb in the present tense.
```

`layers/base/files/.local/share/fleet-skills/own/claude-commits/SKILL.md`:
```text
---
name: claude-commits
description: Use when committing from Claude Code.
---

Leave the session link out of the commit message.
```

`layers/base/keys.yaml`:
```yaml
grok-claude-skills:
  path: ~/.grok/config.toml
  format: toml
  key: [compat, claude, skills]
  hold: enforce
  value: false
grok-claude-instructions:
  path: ~/.grok/config.toml
  format: toml
  key: [compat, claude, agents]
  hold: enforce
  value: false
opencode-claude-skills:
  path: ~/.config/opencode/opencode.json
  format: json
  key: [permissions]
  hold: contain
  value:
    - {action: skill, resource: claude-commits, effect: deny}
```

### Choose the folder

| Harness | Its own folder | Also reads |
| --- | --- | --- |
| Claude Code | `~/.claude/skills` | |
| Codex | `~/.codex/skills` | `~/.agents/skills` |
| OpenCode | `~/.config/opencode/skills` | `~/.agents/skills`, `~/.claude/skills` |
| Grok | `~/.grok/skills` | `~/.agents/skills`, `~/.claude/skills` |
| Antigravity | `~/.gemini/config/skills` | `~/.agents/skills` |

- **For every harness,** use `shared-skill`. Its two links reach all five.
- **For one harness,** use `one-harness-skill` with that harness's own folder.
- **For Claude Code alone,** also stop the two that read its folder. The Grok keys do it for every skill. OpenCode needs one `deny` entry per skill, with the skill's name as `resource`. Without them the skill reaches all three. OpenCode follows the last entry that matches, so a later one that allows every skill undoes the `deny`.
- **For some Nodes,** put the use in a tag's or a Node's scope, as `incident` shows.

### Outside skills

- **Add one** from the same repository with one `shared-skill` use. `path` is the skill's folder in the repository. For another repository, add a `pinned-repository` use with a name of its own. `own` is taken by the fleet's own skills.
- **Read a commit before you pin it.** A skill steers an agent that can run commands as the account. `commit` is a full commit ID in lowercase. Check that every `path` exists in it: a link to a missing folder is no error, and the harness then has no such skill.
- **Update** by changing `commit`. Every skill of that repository moves with it. If the download fails, the old commit stays in place.
- **What drifts.** A changed or deleted file in the checkout and a changed link are drift, and the next apply restores them. A file that someone adds to the checkout is not reported. It stays until a new commit holds a file at the same path, which replaces it without a backup.
- **The Node needs Git,** and a remote that it can read without a prompt.

### The fleet's own skills

- **Every file is declared** by its place under `files/`, so a skill can hold nested files. The [limits of files](files.md#supply-a-file) apply: UTF-8 text only, and never a file named `README.md`.
- **Change** a skill by editing its files. When you take a file out of a skill, declare its path `state: absent` in `files.yaml`, or it stays on the Node.

### Skills that are already there

A skill that someone else placed under another name stays and is never reported. Under the same name, a folder in the way is never replaced: the plan says so and places nothing there until someone moves the folder. A link in the way is backed up and replaced.

### Remove a skill

Deleting a use only withdraws its links: they stay, and the harness goes on loading the skill. To remove the skill, delete the use and declare each of its links absent, in the same scope:

```text
# layers/base/files.yaml
"~/.agents/skills/review": {state: absent}
"~/.claude/skills/review": {state: absent}
```

To remove a repository, set `state: absent` on its use, and remove all of its skills that way in the same edit or before. The plan refuses to remove a checkout that a link still waits for. The removal deletes the checkout with everything in it.

## Write instructions files

The fleet owns each instructions file whole, so an outside edit is drift and the next apply undoes it. Each harness gets a template. A rule that several share is a variable, [as for any file built from pieces](shell-and-git.md#build-one-file-from-several-scopes), and is written once.

`layers/base/files.yaml`:
```yaml
"~/.claude/CLAUDE.md": {template: true}
"~/.codex/AGENTS.md": {template: true}
"~/.config/opencode/AGENTS.md": {template: true}
"~/.grok/AGENTS.md": {template: true}
"~/.gemini/GEMINI.md": {template: true}
```

`layers/base/files/.claude/CLAUDE.md`:
```text
# Instructions

${rules.communication}

## Commits

Never add a co-author line to a commit.

${rules.work}
```

`layers/base/files/.codex/AGENTS.md`:
```text
# Instructions

${rules.communication}

${rules.work}
```

`layers/base/files/.config/opencode/AGENTS.md`:
```text
# Instructions

${rules.communication}

${rules.work}
```

`layers/base/files/.grok/AGENTS.md`:
```text
# Instructions

${rules.communication}

${rules.work}
```

`layers/base/files/.gemini/GEMINI.md`:
```text
# Instructions

${rules.communication}

${rules.work}
```

`layers/base/variables.yaml`:
```yaml
rules:
  communication: |-
    ## Communication

    Say what changed, then why.
  work: ""
```

`layers/tag-work/variables.yaml`:
```yaml
rules:
  work: |-
    ## Work

    Name the ticket in every commit.
```

- **A rule for every harness** is a variable with its text in the base scope, named in every template.
- **A rule for one harness** is plain text in that harness's template, such as the commit rule for Claude Code.
- **A rule for some Nodes** has an empty default in the base scope, and its text in the scope that supplies it.
- **Withdraw a rule for some Nodes** by deleting its variable from the scope that supplies it, with any parent key that leaves empty. For a rule for every harness, take the variable out of every template too. The next apply writes the files without it.
- **Remove a whole file** by replacing its entry in `files.yaml` with `state: absent` and deleting its content. Deleting the entry and the content only withdraws the file: it stays, and the harness goes on reading it.
- **OpenCode and Grok read `~/.claude/CLAUDE.md` too.** Grok stops with the `grok-claude-instructions` key. OpenCode reads it only while `~/.config/opencode/AGENTS.md` is missing, so give OpenCode a file of its own.
- **The first apply replaces a file that is already there** and backs it up under `~/.local/state/handspike/backups` on the Node. Move what the account wants to keep into the fleet's rules first.
- **Never put a secret in a rule.** The text goes into the plan and into every session.
- **Where the harnesses look.** The paths assume that `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `GROK_HOME` and `XDG_CONFIG_HOME` are unset.
