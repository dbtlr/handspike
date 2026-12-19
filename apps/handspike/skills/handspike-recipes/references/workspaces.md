# Place workspaces

Read this when Nodes should hold checkouts of projects that already exist, one folder per workspace, with the tools each project asks mise for, and optionally a T3 Code project for each.

The operator bootstraps a workspace with its own tools: the repository, its first files and any shared records. The fleet places it on each Node with a [repeat](scripts.md#repeat-steps-for-each-entry): the steps once, one entry per workspace. Handspike ships no workspace lane. The steps below are the fleet's own, so change them when the fleet needs something else.

If the fleet only needs Git and mise, omit the entire `t3` step, the `t3` variable and the `tag-t3` file. For a mixed fleet, keep all three and [prepare T3 Code](#register-a-t3-code-project) only on Nodes that opt in.

## Declare the steps once

`layers/base/repeats.yaml`:
```yaml
workspace:
  inputs: [dir, remote]
  steps:
    clone:
      needsFacts: [git]
      inputs:
        DIR: {entry: dir}
        REMOTE: {entry: remote}
      outputs: [path]
      check: |
        test -e "$DIR/.git" || exit 1
        # Git keeps .git when checkout fails. Only a completed clone clears this flag.
        git -C "$DIR" config --local --get handspike.cloning >/dev/null
        test "$?" = 1 || exit 3
        git -C "$DIR" config --local --get-regexp '^remote\..*\.url$' |
          cut -d ' ' -f 2- | grep -Fxq -- "$REMOTE" || exit 3
        printf '%s' "$DIR" > "$HANDSPIKE_OUTPUTS/path" || exit 3
      apply: |
        GIT_TERMINAL_PROMPT=0 git clone -c handspike.cloning=true -- "$REMOTE" "$DIR" || exit 3
        git -C "$DIR" rev-parse --verify 'HEAD^{commit}' >/dev/null || exit 3
        git -C "$DIR" config --local --unset handspike.cloning
    tools:
      needsFacts: ["program:mise"]
      inputs:
        DIR: {step: clone, output: path}
      check: |
        PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/home/linuxbrew/.linuxbrew/bin:$PATH"
        cd -P -- "$DIR" || exit 3
        export MISE_CEILING_PATHS="${PWD%/*}"
        trust=$(mise trust --show) || exit 3
        case $trust in *": untrusted"*) exit 1 ;; esac
        missing=$(mise ls --no-global --missing) || exit 3
        test -z "$missing" || exit 2
      apply: |
        PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/home/linuxbrew/.linuxbrew/bin:$PATH"
        cd -P -- "$DIR" || exit 3
        export MISE_CEILING_PATHS="${PWD%/*}"
        mise trust || exit 3
        missing=$(mise ls --no-global --missing) || exit 3
        test -z "$missing" || mise install $(printf '%s\n' "$missing" | awk '{print $1}')
    t3:
      inputs:
        DIR: {step: clone, output: path}
        REGISTER: "${workspaces.t3}"
      check: |
        case $REGISTER in true) ;; false) exit 0 ;; *) exit 3 ;; esac
        PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
        root=$(cd -- "$DIR" && pwd) || exit 3
        projects=$(curl -qfsS --config "$HOME/.config/t3/projects.curl" \
          --request GET --noproxy '*' --max-time 10) || exit 3
        count=$(jq -er --arg root "$root" '
          .projects | select(type == "array" and all(.[];
            (.workspaceRoot | type == "string") and has("deletedAt")))
          | map(select(.deletedAt == null and .workspaceRoot == $root)) | length
        ' <<< "$projects") || exit 3
        case $count in 1) exit 0 ;; 0) exit 1 ;; *) exit 3 ;; esac
      apply: |
        PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
        t3 project add "$DIR"
```

`layers/base/variables.yaml`:
```yaml
workspaces:
  root: work
  t3: false
```

`layers/tag-t3/variables.yaml`:
```yaml
workspaces:
  t3: true
```

`layers/tag-dev/repeats.yaml`:
```yaml
workspace:
  entries:
    tool:
      dir: "${workspaces.root}/tool"
      remote: "https://example.com/org/tool.git"
    site:
      dir: "${workspaces.root}/site"
      remote: "git@example.com:org/site.git"
```

A relative `dir` is under the managed account's home folder, where every body runs. Adding a workspace takes one entry. The example puts the entries in the `dev` scope. To place them across the fleet, put `entries` next to `inputs` and `steps` in the same `layers/base/repeats.yaml` file.

## What each step keeps

### Clone or reuse the checkout

`clone` uses Git as the managed account. Git can clone into a missing or empty folder. If a nonempty folder has no checkout, Git refuses it. Pick another path or move the folder aside after inspecting it.

For a private repository, prepare the account's Git configuration and credentials for unattended use. `GIT_TERMINAL_PROMPT=0` disables Git's own terminal prompts. SSH also needs the server's verified host key in `known_hosts` and a key usable without a prompt. The step does not inherit a login session's `SSH_AUTH_SOCK`.

An existing checkout must have a fetch URL in its local Git configuration that matches `remote` exactly. A fork can keep its own `origin` when `upstream` matches. If the check fails, verify the checkout and the URL spelling before changing the declaration. The step never pulls, switches branches, rewrites remotes or deletes work.

A new repository needs an initial commit and a valid default branch. Git can report success even when that branch is missing. The recipe sets `handspike.cloning` in the new repository and clears it only after Git checks out a commit. If this flag remains, the check fails. Inspect the checkout, resolve the cause and move the incomplete folder aside before retrying.

### Trust the workspace and install its tools

The `tools` step runs `mise trust`, which allows project configuration to run code. Declare only workspaces whose contents you trust. A remote match helps identify the checkout but cannot verify its contents or local edits.

Install mise before placing the workspace, either directly or through the [packages lane](packages.md). The step checks the account's `~/.local/bin`, the standard Homebrew locations and `/usr/local/bin` before the Agent's `PATH`. It sets `MISE_CEILING_PATHS` to stop lookup before the parent directory. A workspace with no mise configuration needs no change. The step uses `--no-global` to find missing workspace tools and installs just those tools. A newer available release alone is not drift.

### Register a T3 Code project

The optional `t3` step uses the managed account's [T3 Code](https://github.com/pingdotgg/t3code) server. With `workspaces.t3: false`, its check returns immediately without contacting the server. A `t3` tag turns registration on in this example.

On each participating Node, the operator prepares the following before applying the recipe.

1. Install `t3`, curl and jq. Start the account's T3 Code server on loopback. The rig uses T3 Code 0.1.16.
2. Give curl an owner-only file at `~/.config/t3/projects.curl` with just two settings. Set `url` to the local server's `/api/projects` endpoint and `header` to its authorization header for a read-only session scoped to `orchestration:read`. Use the same server and account that `t3 project add` addresses. Keep the file outside the Fleet configuration, restrict it to mode `0600` and renew the session before it expires.

The check reads the project list with GET. A project must have the exact workspace root. A project at a parent directory does not count. Archived projects stay archived. If the list cannot be read, the reply is invalid or two projects share the root, the check fails. Check the server and the read-only session before trying again.

Only an absent project needs an apply. The step runs `t3 project add` once for that folder. It never asks T3 Code to rename or remove an existing project.

## Withdraw a workspace

`layers/host-node-a/repeats.yaml`:
```yaml
workspace:
  entries:
    site: null
```

If `node-a` has never received `site`, this override keeps it out of the plan. Otherwise the next plan proposes retiring the entry's checks. Applying it stops monitoring the entry without running its Bash. The clone, its trust, its tools and its T3 Code project stay. To remove a clone, declare that removal as its own `scripts.yaml` step with `state: absent` and a `down`.

## What stays outside the recipe

Registering a workspace with an editor or another tool belongs in the fleet's own steps, one per tool, as `t3` does for T3 Code. Creating a repository, its first files and shared records is bootstrap, which the operator does before the first entry names it.
