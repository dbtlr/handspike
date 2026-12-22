# Script steps

Read this when no lane or primitive holds the state you need, and you write a Bash `check` and `apply`.

For a change to connectivity, use `changesNetwork: true` and follow
[the network approval and recovery steps](../SKILL.md#mark-changes-to-connectivity).

## Declare a step

`scripts.yaml` maps a step name to its declaration. A narrower scope that declares the same name replaces the whole step, so a field it leaves out reverts to the default.

`layers/base/scripts.yaml`:
```yaml
tool-version:
  inputs:
    VERSION: "${tool.version}"
  outputs: [location]
  check: |
    file="$HOME/.tool-version"
    printf '%s' "$file" > "$HANDSPIKE_OUTPUTS/location" || exit 3
    test -f "$file" || exit 1
    current=$(cat "$file") || exit 3
    test "$current" = "$VERSION" || exit 2
  apply: |
    printf '%s\n' "$VERSION" > "$HOME/.tool-version"
tool-view:
  inputs:
    SOURCE: {step: tool-version, output: location}
  check: |
    test -f "$HOME/.tool-view" || exit 1
    cmp -s "$SOURCE" "$HOME/.tool-view"
    case $? in
      0) exit 0 ;;
      1) exit 2 ;;
      *) exit 3 ;;
    esac
  apply: |
    cp "$SOURCE" "$HOME/.tool-view"
```

`layers/base/variables.yaml`:
```yaml
tool:
  version: "2.1"
```

| Field | Meaning | Default |
| --- | --- | --- |
| `check` | Bash that reports the state through its exit code. Required. | |
| `apply` | Bash that makes the state hold. Required unless `state: absent`. | |
| `down` | Bash that undoes the step. Required for `state: absent`. | |
| `state` | `present` or `absent`. | `present` |
| `inputs` | Environment variables for the bodies: text, which can hold `${variable}` references, or `{step, output}` to take another step's output. | none |
| `outputs` | Names the check writes, one file each, into `$HANDSPIKE_OUTPUTS`. | none |
| `elevation` | `user`, `sudo` or `root`. See below. | `user` |
| `checkAs` | `user`, so a `root` step checks as the managed account. | |
| `passwordlessSudo` | Exact commands the managed account must already be able to run as root without a password. | none |
| `needsFacts` | Inventory checks that must answer first. See below. | none |
| `checkTimeoutSeconds` | The limit on each check, in whole seconds. | 30 |
| `changeTimeoutSeconds` | The limit on each apply or down. | 600 |

## Write the check

The check is the drift test. It runs again at later check-ins, so it must change nothing.

| Check exit | Meaning | `state: present` | `state: absent` |
| --- | --- | --- | --- |
| 0 | Settled | Keep | Run down |
| 1 | Absent | Run apply | Keep |
| 2 | Present, needs an update | Run apply | Run down |
| Any other | The check failed | Fail | Fail |

Translate each command's failure into an explicit exit, as `|| exit 3` does above. A stray 1 or 2 from a failing command would read as absent or outdated. After apply the check must exit 0, and after down it must exit 1, or the step fails.

Each body runs in non-login Bash, from the managed account's home folder, with only the declared inputs and `HANDSPIKE_STATE`, the step's declared state: `present` or `absent`. A check in a drift pass gets `present`. A step with nothing to do on some Nodes, such as one a variable turns off, can exit 0 when `HANDSPIKE_STATE` is `present` and 1 when it is `absent`, so it settles under either declaration without running its apply or down. A `user` or `sudo` body gets the Agent's `PATH`. A `root` body runs through sudo, which sets root's own environment, `HOME` and `PATH` included, so reach the managed account's files there through the working directory, not `$HOME`. The Bash source is literal: handspike substitutes variables in `inputs`, never in the bodies.

## Pass outputs between steps

The check writes each declared output to `$HANDSPIKE_OUTPUTS/<name>`. Use `printf '%s'` to leave out a final newline. A present consumer receives the outputs of the producer's check that exited 0, either at first or when the check runs again after apply. When the consumer and its producer are both absent, the plan reads the producer's outputs with its check, and the read keeps them when that check exits 0 or 2, because under absence both mean the producer is still there. Write outputs before any early exit, as `tool-version` does, so a check that exits 0 always has them. An output name starts with a letter or underscore and holds only letters, digits and underscores. An input `{step: tool-version, output: location}` runs the producing step first and passes the value it found. A missing output fails the consumer before it runs. Unknown steps, undeclared outputs and cycles fail the plan.

A step's `down` also receives the step's own outputs, from the check that exited 0 or 2, under their names.

A present step cannot take an output from an absent step: planning refuses it. When a consumer and its producer are both absent, the consumer goes first. The plan reads the producer's outputs with its check, runs the consumer's check and down with them, and only then runs the producer's check and down. If the read or the consumer fails, the producer's down does not run. If the read finds the producer already absent, each absent consumer, and each absent step downstream of it, completes without running its Bash. Remove by hand anything such a consumer placed outside the producer, such as a record naming the producer's folder.

## Repeat steps for each entry

When the same steps place several things of one kind, such as each workspace a Node holds, declare them once in `repeats.yaml` and list the entries. A repeat names its `inputs` and its `steps`. Each entry gives a text value for every input, and its values can use variables.

`layers/base/repeats.yaml`:
```yaml
checkout:
  inputs: [dir, remote]
  steps:
    clone:
      inputs:
        DIR: {entry: dir}
        REMOTE: {entry: remote}
      outputs: [path]
      check: |
        printf '%s' "$DIR" > "$HANDSPIKE_OUTPUTS/path" || exit 3
        test -d "$DIR/.git" || exit 1
      apply: |
        git clone "$REMOTE" "$DIR"
    hooks:
      inputs:
        DIR: {step: clone, output: path}
      check: |
        current=$(git -C "$DIR" config --local --get core.hooksPath)
        case $? in
          0) test "$current" = .githooks || exit 2 ;;
          1) exit 1 ;;
          *) exit 3 ;;
        esac
      apply: |
        git -C "$DIR" config --local core.hooksPath .githooks
```

`layers/tag-dev/repeats.yaml`:
```yaml
checkout:
  entries:
    tool:
      dir: "/srv/work/tool"
      remote: "https://example.com/org/tool.git"
    site:
      dir: "/srv/work/site"
      remote: "https://example.com/org/site.git"
```

`layers/host-node-a/repeats.yaml`:
```yaml
checkout:
  entries:
    site: null
```

- **Placed steps.** Each entry becomes ordinary script steps named `<repeat>.<entry>.<step>`, such as `checkout.tool.clone`, each with its own plan line, check and drift report. Steps take every field a `scripts.yaml` step takes.
- **Inputs.** `{entry: dir}` passes the entry's `dir`. `{step: clone, output: path}` names a step of the same repeat and reads that step in the same entry. A `scripts.yaml` step can read a placed step by its full name, such as `{step: checkout.tool.clone, output: path}`.
- **Scopes.** A narrower scope replaces a repeat's `inputs` and `steps` together, and replaces an entry as a whole. `null` withdraws an entry: its steps stop being monitored and what they made stays. Tags that disagree about either need the Node to settle it.
- **Names.** Repeat, entry and step names, and the inputs a repeat declares, use only ASCII letters, digits, `-` and `_`. A repeat input cannot be named `state`.
- **Absent entries.** `state: absent` on an entry runs the `down` of each of its steps with the entry's values, consumers first. Every step of the repeat needs a `down`, or planning refuses the entry. A narrower scope that removes an entry restates its values. Keep the absence until every Node that held the entry has applied it, then replace a narrower absent entry with `null`; deleting it would bring the broader present entry back. [Remove a workspace](workspaces.md#remove-a-workspace) shows a whole entry.
- **Planning fails** for a missing or unknown input, an entry `state` other than `present` or `absent`, an absent entry with a step that has no `down`, an `{entry: ...}` or `{step: ...}` the repeat does not declare, entries, or a withdrawal, for a repeat that no scope gives steps, and a placed name that is also a `scripts.yaml` step.

## Compose named recipes

A repeat gives every entry the same steps. When projects need different parts, such as uv for one and a Rust toolchain for another, name each part once in `recipes.yaml` and combine them per use. Every recipe name is the fleet's own. Handspike has no built-in workspace, checkout or editor.

Put the tools on the managed account's PATH. Prepare curl and jq with the [read-only T3 Code client](workspaces.md#register-a-t3-code-project). The API has a current `uv.lock`. The check recognizes uv 0.14.0's message for an outdated environment and fails on other errors.
The Git check requires an exact match with a local remote URL. An unfinished clone keeps its marker and blocks dependent steps until the checkout is repaired.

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
  uv-environment:
    inputs: [directory]
    steps:
      sync:
        inputs: {DIR: "${directory}"}
        check: |
          report=$(uv sync --locked --check --no-python-downloads --directory "$DIR" 2>&1) && exit 0
          case "$report" in
            *"error: The environment is outdated;"*) exit 2 ;;
            *) exit 3 ;;
          esac
        apply: 'uv sync --locked --directory "$DIR"'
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
```

`layers/tag-dev/recipes.yaml`:
```yaml
use:
  api:
    recipe: git-checkout
    with: {path: /srv/work/api, remote: "https://example.com/org/api.git"}
    compose:
      env: {recipe: uv-environment, with: {directory: {ref: directory}}}
      editor: {recipe: t3-project, with: {directory: {ref: directory}}}
  notes:
    recipe: t3-project
    with: {directory: /srv/documents/notes}
```

- **Placed steps.** The Hub expands every use into ordinary script steps before planning: `api.clone`, `api.env.sync`, `api.editor.register` and `notes.register`. A recipe's own `use` nests other recipes, and each name joins with dots, such as `api.source.clone`.
- **Inputs.** A use's `with` gives each input text or a reference. In a recipe, `${name}` names only its own inputs, never a fleet variable. Text in a top-level use can name fleet variables.
- **References.** `expose` offers `{value, requires}`: a value the Hub knows, and the recipe's steps, packages, files, links and keys that must succeed before it holds. In `compose`, `{ref: directory}` takes what the use being added to exposes. Elsewhere `{ref: <use>.<name>}` names a sibling use. A reference passes the value and makes the step wait; it passes no ownership. Here both API steps wait for the clone, not for each other, and `notes.register` waits for nothing.
- **Known before it runs.** A use takes only text or a reference, never a step output, so no result on the Node can change what the plan targets.
- **Scopes.** A narrower scope replaces a recipe, or a use with its `with` and `compose`, as a whole. To add a recipe to a use on one Node, restate the whole use in `layers/host-<node>/recipes.yaml`; other Nodes keep the shared use. Two tags that declare one use or recipe differently fail the plan, naming both tags, until the Node declares it. `null` withdraws a use and leaves what it made in place.
- **Removal.** `state: absent` on a use, or on one addition in `compose`, makes every step it places absent, so each needs a `down`. A use inside a recipe's definition takes no `state`. Once `t3-project`'s `register` step has a `down`, such as `t3 project remove "$DIR"`, `editor: {recipe: t3-project, with: {directory: {ref: directory}}, state: absent}` removes only the registration: the checkout and environment stay. The plan refuses an absent step while a present step, file, link, key or job still waits for it, naming both and the scopes of their uses. Declare the consumers absent too, and the plan removes them first; if one consumer's down fails, the step it waits for stays. Declare that on the use, not on a step inside the recipe: planning checks each recipe on its own first, and refuses one whose absent step still has a present consumer in it, even when the whole use is absent. An absent use places only steps, so planning refuses one whose recipe declares files, links, keys, packages or jobs. Withdraw it instead, a use with `null` and an addition by deleting it from `compose`, which takes no `null`: its jobs go on the next operator apply, and so does each key value the Agent added and can still verify, while its files, links, packages and what its steps made stay. To remove a file, link or package too, declare it with `state: absent` in `files.yaml` or `packages.yaml`.
- **Plan trace.** Under each placed operation, the plan prints `placed by` with each use, its scopes and its recipe, and `waits for` with each prerequisite and the references that carried it. JSON gives the same as `trace`. Read it to check that a step comes from the use and scope you meant.
- **Regrouping.** Moving a combination into its own recipe renames its steps, such as `api.source.clone` to `api.project.source.clone`. For a step that is otherwise the same, the plan shows `move`: the Agent keeps its check and drift history under the new name, and nothing runs. Some steps are not moved: one whose inputs changed, such as a new path or remote; identical steps renamed together, which the plan cannot pair one to one; a step whose check was never recorded; a consumer whose producer moved in an earlier run that stopped before the consumer's own move; and any step on an Agent without the `scripts.move` formula. For those the plan stops monitoring the old name and checks the new one before it runs `apply`, and the drift history starts again. Files, links, keys, packages and jobs are named by their targets, so regrouping leaves them alone.
- **Planning fails**, naming the place in `recipes.yaml`, for an unknown recipe, use or exposed name, a missing or unknown input, a value that is neither text nor a reference, recursive use, a reference or step cycle, or names that collide. An exposed value cannot require an absent package, file or link, even when nothing uses it.

`docs/fleet-configuration.md` in the Handspike repository has the full rules, and shows that moving a combination into its own recipe plans the same work.

### Place files and settings in a recipe

A recipe can also hold `files` and `keys`, which take the fields of `files.yaml` and `keys.yaml`. A file gives its text inline in `content`, with an optional `mode`. A link gives `link`, and a removal gives `state: absent`. In a destination, a link target, `content`, a key's `path` and the strings of a key's `value`, `${name}` names the recipe's inputs and `$${` writes a literal `${`. There is no `template` flag: pass a value through an input. A destination must be under `~/`, so expose a checkout's path in that form.

`layers/tag-web/recipes.yaml`:
```yaml
recipes:
  home-checkout:
    inputs: [path, remote]
    steps:
      clone:
        inputs: {DIR: "${path}", REMOTE: "${remote}"}
        check: 'test -d "$DIR/.git"'
        apply: 'GIT_TERMINAL_PROMPT=0 git clone -- "$REMOTE" "$DIR"'
    expose:
      directory: {value: "~/${path}", requires: [clone]}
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
    recipe: home-checkout
    with: {path: projects/site, remote: "https://example.com/org/site.git"}
    compose:
      config: {recipe: app-config, with: {directory: {ref: directory}, name: site}}
```

- **Placed targets.** The use places `site.clone`, the files `~/projects/site/app.toml` and `~/.config/app/current`, and the setting `site.config.editor`. A file keeps its destination, and a setting is named like a step.
- **Waits.** Each declaration whose text names `directory`, a reference, waits for `site.clone`. One apply clones, then writes, links and edits, and verifies each. A file the clone supplies is backed up and replaced. A failed clone skips all three, and a held clone holds them. A settled checkout is not cloned again.
- **Same rules.** A recipe file cannot share a destination with `files.yaml`, `files/` or another use, and nothing goes beneath a declared link. A setting with `hold: contain` keeps the entries other writers put in that file.

### Wait for a package in a recipe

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
        check: 'systemctl --user is-active --quiet app.service'
        apply: 'systemctl --user restart app.service'
use:
  runtime: {recipe: node-runtime, with: {version: "24"}}
  service: {recipe: node-service, with: {runtime: {ref: runtime.runtime}}}
```

- **Placed package.** The use places the item `mise:node`, which keeps its manager, kind and name on the Node. Two uses, or a use and `packages.yaml`, that declare one package identically place it once. Declarations that differ fail the plan, naming both sources.
- **Waits.** `service.start` waits for the install, and for the mise setup step that the install waits for. One plan and one apply set up mise, install Node.js and start the service. A package already installed within its bounds adds no operation, and the step plans normally.
- **Held and failed.** A package the plan cannot judge, or holds, holds the step and names the package. A failed install skips the step and names the package.
- **Order.** A step with no such reference keeps its place before packages, even when its recipe declares the package. Declaration order never makes a step wait.
- **Trace.** The plan shows `waits for package mise:node` and the chain of references.

### Schedule a job from a recipe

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
- **Waits.** The job's `command` names `command`, a reference that requires the file `~/bin/report` and the package `apt:jq`. One apply writes the executable, installs jq, then installs the schedule. A settled file or package adds no operation. A held one holds the job, and a failed one skips it, each with the reason. A job whose text names no reference waits for nothing.
- **Same rules.** After substitution, the name, the absolute `command` and every other field follow the `jobs.yaml` rules. A system job needs the same one-run sudo, and a job with an `account` needs the same `--approve-jobs`. The plan shows the command and arguments, `placed by` and `waits for file ~/bin/report`.

## Choose the account

| `elevation` | Apply and down run as | Check runs as |
| --- | --- | --- |
| `user` | The managed account | The managed account |
| `sudo` | The managed account, which calls `sudo -k -A` for single commands | The managed account |
| `root` | Root | Root, or the managed account with `checkAs: user` |

Use `sudo` when the program needs the account's own files and only some commands need privilege. Use `root` only when the whole step does. Give a `root` step `checkAs: user` whenever the account can read the result, because a root check cannot run at a scheduled check-in. A `sudo` or `root` step always waits for a person to authorize one apply.

## Check a standing permission

The operator manages sudo rules on the Node. Pairing grants none. Never write a step to expand the Agent's access or change accounts, SSH keys, sudo rules or the SSH service.

Server-pattern `node adopt` refuses any passwordless (`NOPASSWD`) rule for the managed account, so the operator must remove those rules before adopting that Node again.

When the operator permits a specific command without a password, use a user step. List the exact absolute path and literal string arguments in order under `passwordlessSudo`. Give `args: []` for no arguments. Use the same path and arguments with `sudo -k -n -u root --` in the body. Values must be public and single-line. The Agent keeps these checks in its capture scope and local sudo may log them. Keep the distinct list across all selected steps within 16 commands and 16 KiB of JSON.

`layers/tag-server/scripts.yaml`:
```yaml
refresh:
  passwordlessSudo:
    - command: /usr/local/sbin/refresh-example
      args: [--scope, shared]
  check: test -f /var/lib/example/shared.ready
  apply: /usr/bin/sudo -k -n -u root -- /usr/local/sbin/refresh-example --scope shared
```

The Agent lists policy without executing the command. A denial, a password requirement, an inconclusive listing or a missing answer holds the step and its consumers. Compare the numbered declaration with local policy, wait for the new capture scope at check-in and refresh with `handspike-hub node inventory node-a --refresh`. Plan again. The Agent checks again at apply. One-run approval cannot replace a standing rule, and a standing rule never releases a separate elevation hold.

When the command is dynamic, omit the list and let the script check. Use `sudo -k -A` for a command that may need a password and handle errors explicitly.

## Require a fact

`needsFacts` lists inventory checks that must answer before the step plans. An unknown answer holds the step and every step that consumes its outputs. A known `no` lets the step run its own check and install what is missing.

| Fact | Evidence |
| --- | --- |
| `git` | The system Git reports a version. |
| `xcode-tools` | The macOS developer tools include a compiler. |
| `homebrew` | A Homebrew installation is present. |
| `program:NAME` | An executable `NAME` is on the account's `PATH`. |
| `writable:PATH` | The account can write to the directory: an absolute path or one under `~/`. |

`layers/os-darwin/scripts.yaml`:
```yaml
build-directory:
  needsFacts: ["writable:~/Build"]
  check: |
    test -d "$HOME/Build" || exit 1
  apply: |
    mkdir -p "$HOME/Build"
```

## Remove or withdraw

- **Remove.** Set `state: absent` and give a `down`, on a step, a [repeat entry](#repeat-steps-for-each-entry) or a [recipe use](#compose-named-recipes). The check decides whether down runs. Only the declaration that manages a target removes it.
- **Withdraw.** Delete the declaration, or write `null` for an entry or use. The next plan has an operation that stops monitoring the step. It runs no Bash and leaves what the step made.
- **Declare a target once.** The plan refuses an absent step whose check, account and inputs equal a present step's, from any file, because its down would remove what the present step declares. It names both steps with their files and scopes. Handspike compares only the text: two steps that reach one folder through different spellings, such as `work/site` and `./work/site`, or through a path their Bash computes, look unrelated. Write each target one way, and keep native checks in every `down`.

## Keep the step monitorable

The Agent keeps a step's check and inputs to check for drift later. If a body or an input looks like a secret, the Agent leaves the step unchecked, and every plan shows it again. An input counts when its name contains a word such as `token`, `secret`, `password`, `passwd`, `api_key`, `credential`, `private_key`, `authorization`, `bearer`, `cookie` or `session_key`, in any case. Pass a file path under a plain name such as `TOOL_FILE`, and keep real secrets out of the checkout. An input cannot use a name that handspike or Bash sets for itself. Those include `HOME`, `PATH`, `PWD`, `IFS`, `SHLVL`, the `BASH_` names, `HANDSPIKE_ENV`, `HANDSPIKE_OUTPUTS`, `HANDSPIKE_STATE` and `SUDO_ASKPASS`.
