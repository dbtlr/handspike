# Named recipes

Read this when one thing needs several parts, when projects need different parts, or when a file, setting, package or job must wait for something else.

`recipes.yaml` holds `recipes`, each a named combination of script steps, files, links, settings, packages and jobs, and `use`, which places them. The Hub expands every use into ordinary declarations before it plans.

Choose the smallest form that fits:

- **One target, nothing waits for it.** Declare it in its own file, such as `packages.yaml`. It needs no recipe.
- **The same script steps for every entry.** [Repeat them](scripts.md#repeat-steps-for-each-entry).
- **Different parts per project, or parts of different kinds.** Name each part once here and combine them on each use.

Handspike has no built-in workspace, checkout, editor or toolchain. The fleet names its own parts, and a project gets only the parts it needs.

## Declare each part once

This fleet has a Python API, a Rust CLI and a folder of notes. The four parts below know nothing about each other. Each takes what it needs as `inputs`.

`layers/base/recipes.yaml`:
```yaml
recipes:
  git-checkout:
    inputs: [path, remote]
    steps:
      clone:
        inputs: {DIR: "${path}", REMOTE: "${remote}"}
        check: |
          test -e "$DIR/.git" || exit 1
          # Git keeps .git when checkout fails. Only a completed clone clears this flag.
          git -C "$DIR" config --local --get handspike.cloning >/dev/null
          test "$?" = 1 || exit 3
          git -C "$DIR" config --local --get-regexp '^remote\..*\.url$' |
            cut -d ' ' -f 2- | grep -Fxq -- "$REMOTE" || exit 3
        apply: |
          GIT_TERMINAL_PROMPT=0 git clone -c handspike.cloning=true -- "$REMOTE" "$DIR" || exit 3
          git -C "$DIR" rev-parse --verify 'HEAD^{commit}' >/dev/null || exit 3
          git -C "$DIR" config --local --unset handspike.cloning
    expose:
      directory: {value: "${path}", requires: [clone]}
      destination: {value: "~/${path}", requires: [clone]}
  uv-environment:
    inputs: [directory, venv]
    steps:
      sync:
        inputs: {DIR: "${directory}", VENV_DIR: "${directory}/${venv}"}
        check: |
          # uv looks for a relative folder under the project, not under the home folder.
          case "$VENV_DIR" in /*) ;; *) VENV_DIR="$PWD/$VENV_DIR" ;; esac
          export UV_PROJECT_ENVIRONMENT="$VENV_DIR"
          if test "$HANDSPIKE_STATE" = absent; then test -e "$VENV_DIR" && exit 0; exit 1; fi
          report=$(uv sync --locked --check --no-python-downloads --directory "$DIR" 2>&1) && exit 0
          case "$report" in
            *"error: The environment is outdated;"*) exit 2 ;;
            *) exit 3 ;;
          esac
        apply: |
          # uv looks for a relative folder under the project, not under the home folder.
          case "$VENV_DIR" in /*) ;; *) VENV_DIR="$PWD/$VENV_DIR" ;; esac
          export UV_PROJECT_ENVIRONMENT="$VENV_DIR"
          uv sync --locked --no-python-downloads --directory "$DIR"
        down: |
          case "$VENV_DIR" in "$DIR"/?*) ;; *) exit 3 ;; esac
          rm -r -- "$VENV_DIR"
  rustup-toolchain:
    inputs: [directory]
    steps:
      toolchain:
        inputs: {DIR: "${directory}"}
        check: |
          cd "$DIR" || exit 3
          report=$(RUSTUP_AUTO_INSTALL=0 rustup show active-toolchain 2>&1) && exit 0
          case "$report" in
            *"specifies an uninstalled toolchain"*) exit 1 ;;
            *) exit 3 ;;
          esac
        apply: 'cd "$DIR" && rustup toolchain install'
        down: |
          cd "$DIR" || exit 3
          active=$(RUSTUP_AUTO_INSTALL=0 rustup show active-toolchain 2>/dev/null | cut -d ' ' -f 1)
          test -n "$active" || exit 3
          rustup toolchain uninstall "$active"
  t3-project:
    inputs: [directory]
    steps:
      register:
        inputs: {DIR: "${directory}"}
        check: |
          root=$(cd -- "$DIR" && pwd) || exit 3
          projects=$(curl -qfsS --config "$HOME/.config/t3/projects.curl" --request GET --noproxy '*' --max-time 10) || exit 3
          count=$(jq -er --arg root "$root" '
            .projects | select(type == "array" and all(.[];
              (.workspaceRoot | type == "string") and has("deletedAt")))
            | map(select(.deletedAt == null and .workspaceRoot == $root)) | length
          ' <<< "$projects") || exit 3
          case $count in 1) exit 0 ;; 0) exit 1 ;; *) exit 3 ;; esac
        apply: 't3 project add "$DIR"'
        down: |
          root=$(cd -- "$DIR" && pwd) || exit 3
          # Without --force, T3 Code refuses a project that still has threads.
          t3 project remove "$root" || {
            echo "T3 Code kept the project at $root. This step never deletes threads." >&2
            exit 3
          }
  python-project:
    inputs: [path, remote]
    use:
      project:
        recipe: git-checkout
        with: {path: "${path}", remote: "${remote}"}
        compose:
          env: {recipe: uv-environment, with: {directory: {ref: directory}, venv: .venv}}
          editor: {recipe: t3-project, with: {directory: {ref: directory}}}
    expose: {directory: project.directory}
```

- **Inputs.** `${name}` names only the recipe's own inputs, never a fleet variable. A use supplies every input in `with`.
- **Expose.** `{value, requires}` offers a value the Hub knows, and the recipe's steps, packages, files, links and keys that must succeed before it holds. `<use>.<name>` passes on a value that one of the recipe's own uses exposes, as `python-project` does.
- **Requirements of this example.** The API has a current `uv.lock`, and the CLI names its toolchain in a toolchain file. The operator puts git, uv with a Python it can use, rustup and T3 Code on the managed account's PATH, and prepares curl and jq with the [read-only T3 Code client](workspaces.md#register-a-t3-code-project). The checks recognize the drift messages of uv 0.14.0 and rustup 1.29.4 and exit 3 on any other failure. The clone check requires an exact match with a local remote URL. An unfinished clone keeps its marker and blocks what waits for it until someone repairs the checkout.

## Combine parts on a use

`compose` adds recipes to one use without editing the shared recipe.

`layers/base/variables.yaml`:
```yaml
work:
  root: work
```

`layers/tag-dev/recipes.yaml`:
```yaml
use:
  api:
    recipe: git-checkout
    with: {path: "${work.root}/api", remote: "https://example.com/org/api.git"}
    compose:
      env: {recipe: uv-environment, with: {directory: {ref: directory}, venv: .venv}}
      editor: {recipe: t3-project, with: {directory: {ref: directory}}}
  cli:
    recipe: git-checkout
    with: {path: "${work.root}/cli", remote: "https://example.com/org/cli.git"}
    compose:
      tools: {recipe: rustup-toolchain, with: {directory: {ref: directory}}}
  notes:
    recipe: t3-project
    with: {directory: documents/notes}
```

This places six steps, named by use and step: `api.clone`, `api.env.sync`, `api.editor.register`, `cli.clone`, `cli.tools.toolchain` and `notes.register`. The CLI has no editor part, so no editor step exists for it. Leave a part out rather than add one that always reports success.

## Pass a path or a reference

A value in `with` is text or a reference:

| Write | When | The consumer |
| --- | --- | --- |
| `documents/notes`, or text with a fleet variable in a top-level use | Nothing in the configuration makes the target. | Waits for nothing. |
| `{ref: directory}` in `compose` | The use you add to exposes the value. | Waits for what the value `requires`. |
| `"${directory}/backend"` in a use inside a recipe | The text names an input of that recipe, and its use bound the input to a reference. This passes a subfolder of a checkout. | Waits for what that reference requires. |
| `{ref: api.directory}` elsewhere | A use at the same level exposes the value. | Waits for what the value `requires`. |

**Only a reference makes a use wait,** directly or through an input bound to one. The API's path written out as text would give `api.env.sync` the right folder and nothing to wait for. Pass a reference whenever another part makes the target.

Bind each part to the reference it needs, not to the part before it. `api.env.sync` and `api.editor.register` both wait for `api.clone` and not for each other, so a failed environment leaves the registration running. If the clone fails, both are skipped.

A use never takes a step output. The Hub fixes every target before anything runs.

## Name the combination

When several projects need the same parts, use a recipe that holds the combination. `python-project` above contains the same uses and additions as `api`, so this places the same targets with the same prerequisites:

`layers/host-node-b/recipes.yaml`:
```yaml
use:
  api:
    recipe: python-project
    with: {path: "${work.root}/api", remote: "https://example.com/org/api.git"}
```

Use either form at any level. A use of `python-project` can still take additions of its own through `compose`, with the values the recipe exposes.

The named form renames the steps, such as `api.clone` to `api.project.clone`. For a step that is otherwise the same, the plan shows `move`: the Agent keeps its check and drift history under the new name, and nothing runs. The plan instead stops monitoring the old name and checks the new one, which starts a new drift history, when:

- the step's inputs changed, such as a new path or remote,
- identical steps are renamed together, so the plan cannot pair them,
- the step's check was never recorded,
- its producer moved in an earlier run that stopped before the step's own move, or
- the Agent has no `scripts.move` formula.

Handspike tracks files, links, keys, packages and jobs by their targets, so regrouping leaves them alone, although a key's name in the plan follows its uses.

## Share a target

Declare each target once and let every consumer reference it. A reference passes a value and a prerequisite, never ownership: only the declaration that manages the checkout can remove it, and `notes` can never create or remove the notes folder. Packages are the one exception to declaring once: identical declarations of one package agree.

Handspike compares the inputs of script steps as text. Write one folder the same way everywhere, because `work/api` and `./work/api` look like two targets.

## Change one Node

A narrower scope replaces a recipe, or a use with its `with` and `compose`, as a whole. In `layers/host-<node>/recipes.yaml`:

- **To add a part on one Node,** declare a use of its own that references the shared one, such as `api-editor: {recipe: t3-project, with: {directory: {ref: api.directory}}}`. The shared use stays as it is.
- **To change or drop a part,** restate the whole use. Other Nodes keep the shared one.

Two tags that declare one use or recipe differently fail the plan, naming both tags, until the Node declares it.

## Withdraw or remove

These are different requests:

- **Withdraw** stops handspike managing something and leaves it in place, except a job and a key value the Agent added, which go. Write `null` for a use. For an addition, restate the use without it: `compose` takes no `null`.
- **Remove** takes it off the Node. Set `state: absent` on the use, or on one addition, and keep the rest of the declaration.

Here `node-a` removes the API's editor registration, keeps its checkout and environment, and stops managing the notes registration, which stays in the editor:

`layers/host-node-a/recipes.yaml`:
```yaml
use:
  api:
    recipe: git-checkout
    with: {path: "${work.root}/api", remote: "https://example.com/org/api.git"}
    compose:
      env: {recipe: uv-environment, with: {directory: {ref: directory}, venv: .venv}}
      editor: {recipe: t3-project, with: {directory: {ref: directory}}, state: absent}
  notes: null
```

What each does to what a use placed:

| Placed | Withdrawn | `state: absent` |
| --- | --- | --- |
| Script step | Stays, unmonitored | Its `down` runs, so it needs one |
| File, link or package | Stays | Refused. Withdraw it, then declare it absent in `files.yaml` or `packages.yaml` |
| Key | The value the Agent added goes at the next operator apply, if it can still verify it | Refused. Withdraw it |
| Job | Goes at the next operator apply | Refused. Withdraw it |

- **Consumers first.** The plan refuses an absent step while a present step, file, link, key or job still waits for it, and names both with the scopes of their uses. Declare the consuming steps absent too, or withdraw what waits. When all are absent, the consumers' downs run first, and if one fails, the step it waits for stays.
- **Whole use.** `state: absent` on `api` itself would remove the registration, the environment and then the checkout. `git-checkout` above has no `down`, so planning refuses that. Copy the `down` of the `clone` step in the [workspace example](workspaces.md#declare-the-steps-once), which takes the same inputs and refuses a checkout that holds local work.
- **What the account shares.** A `down` can reach past its own project, and the plan cannot see that. The `down` of `rustup-toolchain` uninstalls the toolchain for the whole account, also when another project uses it, and without a toolchain file it uninstalls the account's default. Remove that part only when nothing else on the account needs the toolchain. Otherwise withdraw it.
- **Where `state` goes.** Only a top-level use and its additions take `state`, not a use inside a recipe's definition. Set it on the use, not on a step inside the recipe: planning checks each recipe on its own, and refuses one whose absent step still has a present consumer in it, even when the whole use is absent. An addition inside an absent use cannot be `present`.

## Place files and settings in a recipe

A recipe can also hold `files` and `keys`, which take the fields of `files.yaml` and `keys.yaml`. A file gives its text inline in `content`, with an optional `mode`. A link gives `link`, and a removal gives `state: absent`. In a destination, a link target, `content`, a key's `path` and the strings of a key's `value`, `${name}` names the recipe's inputs and `$${` writes a literal `${`. There is no `template` flag: pass a value through an input. A destination must be under `~/`, so `git-checkout` exposes the checkout's path in that form too, as `destination`.

`layers/tag-web/recipes.yaml`:
```yaml
recipes:
  app-config:
    inputs: [directory, name]
    files:
      "${directory}/app.toml": {content: "name = \"${name}\"\n", mode: "0600"}
      "~/.config/app/current": {link: "${directory}"}
    keys:
      editor:
        path: "${directory}/.vscode/settings.json"
        format: json
        key: [extensions]
        hold: contain
        value: ["${name}.lint"]
use:
  site:
    recipe: git-checkout
    with: {path: "${work.root}/site", remote: "https://example.com/org/site.git"}
    compose:
      config: {recipe: app-config, with: {directory: {ref: destination}, name: site}}
```

- **Placed targets.** The use places `site.clone`, the files `~/work/site/app.toml` and `~/.config/app/current`, and the setting `site.config.editor`. A file keeps its destination, and a setting is named like a step.
- **Waits.** Each declaration whose text names `directory`, which the use bound to a reference, waits for `site.clone`. One apply clones, then writes, links and edits, and verifies each. A file the clone supplies is backed up and replaced. A failed clone skips all three, and a held clone holds them. A settled checkout is not cloned again.
- **Same rules.** A recipe file cannot share a destination with `files.yaml`, `files/` or another use, and nothing goes beneath a declared link. The Agent creates missing parent folders. A setting with `hold: contain` keeps the entries other writers put in that file.

## Wait for a package in a recipe

A recipe can declare `packages`, a map of recipe-local names to items that take the fields of an item in `packages.yaml`: `manager`, `name`, `version`, `state`, `options`, `autoUpdate` and `changesNetwork`. In `name` and `version`, `${name}` names the recipe's inputs. Manager-wide settings and `setup` stay in `packages.yaml`. A step, file, link, key or job waits for a package only through a reference: an `expose` entry lists the package in `requires`, and the consumer takes that value through a `{ref: …}` input. Nothing else makes a script step wait for a package, because script steps run before packages.

`layers/tag-runtime/recipes.yaml`:
```yaml
recipes:
  node-runtime:
    inputs: [version]
    packages:
      node: {manager: mise, name: node, version: "${version}"}
    expose:
      runtime: {value: "${version}", requires: [node]}
  node-service:
    inputs: [runtime]
    steps:
      start:
        inputs: {RUNTIME: "${runtime}"}
        check: |
          export XDG_RUNTIME_DIR="/run/user/$UID"
          state=$(systemctl --user show app.service --property=ActiveState --value) || exit 3
          test "$state" = active || exit 1
        apply: |
          export XDG_RUNTIME_DIR="/run/user/$UID"
          systemctl --user restart app.service
use:
  runtime: {recipe: node-runtime, with: {version: "24"}}
  service: {recipe: node-service, with: {runtime: {ref: runtime.runtime}}}
```

- **Placed package.** The use places the item `mise:node`, which keeps its manager, kind and name on the Node. Two uses, or a use and `packages.yaml`, that declare one package identically place it once. Declarations that differ fail the plan, naming both sources.
- **Waits.** `service.start` waits for the install, and for the mise setup step that the install waits for. One plan and one apply set up mise, install Node.js and start the service. A package already installed within its bounds adds no operation, and the step plans normally.
- **User services.** A step's Bash does not get the variables of a login session, so it sets `XDG_RUNTIME_DIR` for `systemctl --user` itself. Do not use `is-active` as a check: it exits 3 for a stopped service, which fails the step instead of starting the service.
- **Held and failed.** A package the plan cannot judge, or holds, holds the step and names the package. A failed install skips the step and names the package.
- **Order.** A step with no such reference keeps its place before packages, even when its recipe declares the package. Declaration order never makes a step wait.
- **Trace.** The plan shows `waits for package mise:node` and the chain of references.

## Schedule a job from a recipe

A recipe can declare `jobs`, a map of job names to jobs that take every field of a job in [`jobs.yaml`](jobs.md). The key is the job's name on the Node. In the key, in `command`, in each item of `args` and in `log`, `${name}` names the recipe's inputs and `$${` writes a literal `${`. `schedule`, `catchUp`, `availability` and `account` are literal. `expose.requires` can name a recipe file or link by its destination as the recipe writes it, and a key by its name, as well as a step or a package.

`layers/tag-reports/recipes.yaml`:
```yaml
recipes:
  report-tool:
    inputs: [home]
    packages:
      jq: {manager: apt, name: jq}
    files:
      "~/bin/report": {content: "#!/bin/sh\nexec jq . \"$1\"\n", mode: "0755"}
    expose:
      command: {value: "${home}/bin/report", requires: ["~/bin/report", jq]}
  nightly-report:
    inputs: [command, project]
    jobs:
      "report-${project}":
        command: "${command}"
        args: ["/srv/data/${project}.json"]
        log: "~/report-${project}.log"
        schedule: {at: ["02:30"]}
use:
  reports:
    recipe: report-tool
    with: {home: /home/user}
    compose:
      nightly: {recipe: nightly-report, with: {command: {ref: command}, project: api}}
```

- **Placed job.** The use places `report-api`, an ordinary scheduled job with that name. The name comes from the key, not from the uses, so moving the job into another recipe keeps it. Two uses that produce one name, or a use and `jobs.yaml` with that name, fail the plan, naming both.
- **Waits.** The job's `command` names `command`, a reference that requires the file `~/bin/report` and the package `apt:jq`. One apply writes the executable, installs jq, then installs the schedule. A settled file or package needs no change, and the job does not wait for it. A matching file can still show `monitor`, which only starts its drift check. A held one holds the job, and a failed one skips it, each with the reason. A job whose text names no reference waits for nothing.
- **Same rules.** After substitution, the name, the absolute `command` and every other field follow the `jobs.yaml` rules. A system job needs the same sudo, and a job with an `account` needs the same `--approve-jobs`. The plan shows the command and arguments, `placed by` and `waits for file ~/bin/report`.

## Read the plan

Under each placed operation, the plan prints `placed by` with each use, its scopes and its recipe, and `waits for` with each prerequisite and the references that carried it. JSON gives the same as `trace`. Use it to check that every part waits for what you meant and nothing else.

Planning fails, naming the place in `recipes.yaml`, for an unknown recipe, use or exposed name, a missing or unknown input, a value that is neither text nor a reference, recursive use, a reference or step cycle, or names that collide. An exposed value cannot require an absent package, file or link, even when nothing uses it. `docs/fleet-configuration.md` in the Handspike repository has the full rules.
