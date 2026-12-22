# Place workspaces

Read this when Nodes should hold checkouts of projects that already exist, one folder per workspace, with the tools each project asks mise for, and optionally a T3 Code project for each, or should remove one of them.

The operator bootstraps a workspace with its own tools: the repository, its first files and any shared records. The fleet places it on each Node with a [repeat](scripts.md#repeat-steps-for-each-entry): the steps once, one entry per workspace. Handspike ships no workspace lane and no built-in workspace. The steps below are one fleet's choice, so change them when the fleet needs something else. When projects need different parts, such as a toolchain for one and an editor for another, [compose named recipes](scripts.md#compose-named-recipes) instead.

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
      down: |
        # Delete only the checkout the check matched, and only when everything in it is
        # also somewhere else. A Git command that fails stops the step.
        # A trailing slash would make test -L and rm follow a symbolic link.
        while test "$DIR" != "${DIR%/}"; do DIR=${DIR%/}; done
        if test -z "$DIR" || test -L "$DIR" || test ! -d "$DIR/.git" || test -L "$DIR/.git"; then
          echo "$DIR is not a checkout with its own .git folder. Left in place." >&2
          exit 3
        fi
        top=$(git -C "$DIR" rev-parse --show-toplevel) || exit 3
        here=$(cd -P -- "$DIR" && pwd -P) || exit 3
        test "$top" = "$here" || { echo "Git reads $DIR as part of $top. Left in place." >&2; exit 3; }
        urls=$(git -C "$DIR" config --local --get-regexp '^remote\..*\.url$') || exit 3
        cut -d ' ' -f 2- <<< "$urls" | grep -Fxq -- "$REMOTE" ||
          { echo "$DIR has no remote $REMOTE. Left in place." >&2; exit 3; }
        found=0
        report() {
          test -n "$2" || return 0
          found=1
          printf '%s:\n' "$1" >&2
          head -n 10 <<< "$2" | sed 's/^/  /' >&2
        }
        out=$(git -C "$DIR" status --porcelain --untracked-files=all --ignored --ignore-submodules=none) || exit 3
        report "Changed, untracked or ignored files" "$out"
        out=$(git -C "$DIR" ls-files -v) || exit 3
        report "Files Git is told not to check" "$(grep -v '^H ' <<< "$out")"
        out=$(git -C "$DIR" stash list) || exit 3
        report "Stash entries" "$out"
        out=$(git -C "$DIR" worktree list --porcelain) || exit 3
        report "Other worktrees" "$(grep '^worktree ' <<< "$out" | tail -n +2)"
        # Every local ref counts, tags too. The stash is reported above.
        out=$(git -C "$DIR" rev-list --oneline --exclude=refs/stash --all HEAD --not --remotes --) || exit 3
        report "Commits that no remote-tracking branch holds" "$out"
        test "$found" = 0 || { echo "Left $DIR in place." >&2; exit 1; }
        rm -r -- "$DIR"
    tools:
      needsFacts: ["program:mise"]
      inputs:
        DIR: {step: clone, output: path}
      check: |
        PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/home/linuxbrew/.linuxbrew/bin:$PATH"
        if test "$HANDSPIKE_STATE" = absent && test ! -e "$DIR"; then exit 1; fi
        cd -P -- "$DIR" || exit 3
        export MISE_CEILING_PATHS="${PWD%/*}"
        trust=$(mise trust --show) || exit 3
        # Under absence only trust counts: a folder with nothing trusted has nothing to revoke.
        if test "$HANDSPIKE_STATE" = absent; then
          case $trust in *": trusted"*) exit 0 ;; *) exit 1 ;; esac
        fi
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
      down: |
        PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/home/linuxbrew/.linuxbrew/bin:$PATH"
        cd -P -- "$DIR" || exit 3
        export MISE_CEILING_PATHS="${PWD%/*}"
        mise trust --untrust
    t3:
      inputs:
        DIR: {step: clone, output: path}
        REGISTER: "${workspaces.t3}"
      check: |
        # A Node that has not opted in settles under either state without contacting T3 Code.
        case $REGISTER in
          true) ;;
          false) test "$HANDSPIKE_STATE" = absent && exit 1; exit 0 ;;
          *) exit 3 ;;
        esac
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
      down: |
        test "$REGISTER" = true || exit 3
        PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
        root=$(cd -- "$DIR" && pwd) || exit 3
        # Without --force, T3 Code refuses a project that still has threads.
        t3 project remove "$root" || {
          echo "T3 Code kept the project at $root. This step never deletes threads." >&2
          exit 3
        }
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

An existing checkout must have a fetch URL in its local Git configuration that matches `remote` exactly. A fork can keep its own `origin` when `upstream` matches. If the check fails, verify the checkout and the URL spelling before changing the declaration. The apply never pulls, switches branches, rewrites remotes or deletes work. Only the down deletes a checkout, as [Remove a workspace](#remove-a-workspace) describes.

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

Only an absent project needs an apply. The step runs `t3 project add` once for that folder. It never renames a project, and it removes one only when the entry is [declared absent](#remove-a-workspace).

## Withdraw a workspace

`layers/host-node-a/repeats.yaml`:
```yaml
workspace:
  entries:
    site: null
```

If `node-a` has never received `site`, this override keeps it out of the plan. Otherwise the next plan proposes retiring the entry's checks. Applying it stops monitoring the entry without running its Bash. The clone, its trust, its tools and its T3 Code project stay. To remove them, [declare the entry absent](#remove-a-workspace) instead.

## Remove a workspace

`layers/host-node-b/repeats.yaml`:
```yaml
workspace:
  entries:
    tool:
      dir: "${workspaces.root}/tool"
      remote: "https://example.com/org/tool.git"
      state: absent
```

`state: absent` runs the `down` of each step of the entry with the entry's values. A narrower scope replaces an entry as a unit, so restate `dir` and `remote` as the broader scope declares them: the downs act on those values, and the clone down refuses a checkout whose remotes do not match. To remove a workspace from every Node, set `state: absent` where the entry is declared.

The plan first reads the checkout's path with the `clone` check. It then runs the `tools` and `t3` downs, and the `clone` down only after both succeed. If the read finds no checkout, `tools` and `t3` complete without running their Bash. A T3 Code project left for a checkout that is already gone stays: remove it with `t3 project remove`.

- **`tools`** revokes the folder's mise trust with `mise trust --untrust`. The tools stay installed, because other workspaces can share them. Under `state: absent` the check reads `HANDSPIKE_STATE` and counts only trust, so a folder with no mise configuration, or no folder, has nothing to revoke.
- **`t3`** runs `t3 project remove` for the exact workspace root, without `--force`. T3 Code refuses a project that still has threads, so the step fails, and the project, its threads and the checkout stay. Move or delete the threads in T3 Code first, or withdraw the entry with `null` to keep the workspace. With `workspaces.t3: false` the check reads `HANDSPIKE_STATE` and settles under either state without contacting T3 Code.
- **`clone`** deletes the checkout folder, and only a folder whose own `.git` folder has a fetch URL that matches `remote`. It refuses a symbolic link, a linked worktree and a folder that Git reads as part of another repository.

The clone down exits 1 and leaves the folder in place when the checkout has any of these:

- staged or unstaged changes, including files Git is told not to check (`assume-unchanged` or `skip-worktree`),
- untracked or ignored files,
- stash entries,
- other worktrees, including stale ones that `git worktree prune` would remove,
- a commit reachable from a local branch, tag or other local ref, or from `HEAD`, detached or not, that no remote-tracking branch holds.

The down never fetches, so a commit counts as pushed when the last fetch recorded it. Nothing else in the `.git` folder is checked: a local tag or other ref on a pushed commit, local Git configuration and hooks go with the folder, and inside a submodule only what the checkout itself reports counts. Push or copy them first.

The down exits 3 when the folder is not the declared checkout or a Git command fails. The run keeps only the exit code, such as `down exited 1`, and not what the down wrote to standard error. To see what blocks it, run the same checks in the checkout: `git status --ignored`, `git ls-files -v | grep -v '^H '`, `git stash list`, `git worktree list` and `git log --exclude=refs/stash --all HEAD --not --remotes`. For a failed `t3` down, `t3 thread list --project <folder>` shows the threads.

Resolve what blocks the down and apply again: the plan keeps the down until it succeeds. By then `tools` and `t3` have already run their downs, so to keep the workspace after all, declare the entry present again.

Give each workspace one entry. The plan refuses an absent entry with the same `dir` and `remote` as a present entry, naming both, because its downs would revoke the present entry's trust and T3 Code project and delete its checkout. The steps see the folder only as text, so the plan cannot tell that `work/site` and `./work/site`, or a symbolic link to the folder, name one checkout. Spell each `dir` the same way in every scope, and before declaring an entry absent, check that no other entry names its folder. The clone down's own checks still keep a checkout with local work, but not a clean, pushed one.

Keep the absence declared until every Node that held the workspace has applied it, including Nodes that were offline. Then replace an absent entry in a narrower scope with `null`, which keeps the broader entry withdrawn on those Nodes. Deleting it would bring the broader present entry back, and the next apply would clone the workspace again. An entry that is absent where it is declared can be deleted.

## What stays outside the recipe

Registering a workspace with an editor or another tool belongs in the fleet's own steps, one per tool, as `t3` does for T3 Code. Creating a repository, its first files and shared records is bootstrap, which the operator does before the first entry names it.
