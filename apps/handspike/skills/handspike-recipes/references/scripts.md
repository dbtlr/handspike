# Script steps

Read this when no lane or primitive holds the state you need, and you write a Bash `check` and `apply`.

For ordered work that an operator starts, on one Node or across several, write the steps in [a procedure](procedures.md) instead.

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

## Set time limits

At its limit a body is stopped with the programs it started, and the step fails. This includes a body that runs as root. Give a slow body a limit that it cannot reach by accident.

A command that a body runs through `sudo` is the exception: the managed account cannot stop it. When it is still running at the limit, the step's outcome is unknown, the rest of the run is skipped, and the Hub starts no catch-up for the Node until an operator checks it and applies again, even when that apply has nothing to send. Files, links, settings and step moves that were cut off hold nothing. The Agent's scheduled upgrades and installed jobs go on, and an upgrade whose own outcome is unknown waits for an apply without holding catch-up. Use `elevation: root` for slow root work.

Drift checks run again at each pass, so a check that hangs in sudo can start again beside itself. Give such a check `elevation: root`, without `checkAs: user`, so that its limit stops it.

A body's own exit of 128 or more shows as 125.

## Write the check

The check is the drift test. It runs again at later check-ins, so it must change nothing.

| Check exit | Meaning | `state: present` | `state: absent` |
| --- | --- | --- | --- |
| 0 | Settled | Keep | Run down |
| 1 | Absent | Run apply | Keep |
| 2 | Present, needs an update | Run apply | Run down |
| Any other | The check failed | Fail | Fail |

Translate each command's failure into an explicit exit, as `|| exit 3` does above. A stray 1 or 2 from a failing command would read as absent or outdated. After apply the check must exit 0, and after down it must exit 1, or the step fails.

Each body runs in non-login Bash, from the managed account's home folder, with only the declared inputs and `HANDSPIKE_STATE`, the step's declared state: `present` or `absent`. A check in a drift pass gets `present`. A step with nothing to do on some Nodes, such as one a variable turns off, can exit 0 when `HANDSPIKE_STATE` is `present` and 1 when it is `absent`, so it settles under either declaration without running its apply or down. A `user` or `sudo` body searches the Agent's `PATH` and then `~/.local/bin`, so it finds every program that a `program:NAME` fact reports. When both hold a program, the body takes the copy on the Agent's `PATH`. To choose another copy, give its full path or put its folder at the start of `PATH`: a folder added to the end is searched after `~/.local/bin`. Give the full path in a sudo call too, because on macOS sudo passes the body's `PATH` on to root by default. The program can still start others by name from that `PATH`. To limit them to the system folders, set it for the call: `PATH=/usr/bin:/bin:/usr/sbin:/sbin sudo -k -A -u root /full/path/program`. A `root` body runs through sudo, whose rules on each Node decide its `HOME` and `PATH`, so reach the managed account's files there through the working directory, not `$HOME`. The Bash source is literal: handspike substitutes variables in `inputs`, never in the bodies.

## Pass outputs between steps

The check writes each declared output to `$HANDSPIKE_OUTPUTS/<name>`. Use `printf '%s'` to leave out a final newline. A present consumer receives the outputs of the producer's check that exited 0, either at first or when the check runs again after apply. When the consumer and its producer are both absent, the plan reads the producer's outputs with its check, and the read keeps them when that check exits 0 or 2, because under absence both mean the producer is still there. Write outputs before any early exit, as `tool-version` does, so a check that exits 0 always has them. An output name starts with a letter or underscore and holds only letters, digits and underscores. An input `{step: tool-version, output: location}` runs the producing step first and passes the value it found. A missing output fails the consumer before it runs. Unknown steps, undeclared outputs and cycles fail the plan.

A step's `down` also receives the step's own outputs, from the check that exited 0 or 2, under their names.

A present step cannot take an output from an absent step: planning refuses it. When a consumer and its producer are both absent, the consumer goes first. The plan reads the producer's outputs with its check, runs the consumer's check and down with them, and only then runs the producer's check and down. If the read or the consumer fails, the producer's down does not run. If the read finds the producer already absent, each absent consumer, and each absent step downstream of it, completes without running its Bash. Remove by hand anything such a consumer placed outside the producer, such as a record naming the producer's folder.

## Repeat steps for each entry

When the same steps place several things of one kind, such as each workspace a Node holds, declare them once in `repeats.yaml` and list the entries. When the entries need different parts, or parts that are not script steps, use [named recipes](recipes.md) instead. A repeat names its `inputs` and its `steps`. Each entry gives a text value for every input, and its values can use variables.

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
- **Files.** One `repeats.yaml` can hold `entries` beside `inputs` and `steps`. A scope that holds only `entries` adds to the wider scopes' entries, or replaces the ones it names.
- **Folders.** A relative path such as `work/tool` starts at the managed account's home folder, where every body runs.
- **Scopes.** A narrower scope replaces a repeat's `inputs` and `steps` together, and replaces an entry as a whole. `null` withdraws an entry: its steps stop being monitored and what they made stays. Tags that disagree about either need the Node to settle it.
- **Names.** Repeat, entry and step names, and the inputs a repeat declares, use only ASCII letters, digits, `-` and `_`. A repeat input cannot be named `state`.
- **Absent entries.** `state: absent` on an entry runs the `down` of each of its steps with the entry's values, consumers first. Every step of the repeat needs a `down`, or planning refuses the entry. A narrower scope that removes an entry restates its values. Keep the absence until every Node that held the entry has applied it, then replace a narrower absent entry with `null`; deleting it would bring the broader present entry back. [Remove a workspace](workspaces.md#remove-a-workspace) shows a whole entry.
- **Planning fails** for a missing or unknown input, an entry `state` other than `present` or `absent`, an absent entry with a step that has no `down`, an `{entry: ...}` or `{step: ...}` the repeat does not declare, entries, or a withdrawal, for a repeat that no scope gives steps, and a placed name that is also a `scripts.yaml` step.

## Choose the account

| `elevation` | Apply and down run as | Check runs as |
| --- | --- | --- |
| `user` | The managed account | The managed account |
| `sudo` | The managed account, which calls `sudo -k -A -u root` for single commands | The managed account |
| `root` | Root | Root, or the managed account with `checkAs: user` |

Use `sudo` when the program needs the account's own files and only some commands need privilege. Use `root` only when the whole step does. Give a `root` step `checkAs: user` whenever the account can read the result, because a root check cannot run at a scheduled check-in on a Node that asks for a password. There, a `root` step waits for a person to authorize one apply. So does a `sudo` step, unless it [lists every command it runs through sudo](#check-a-standing-permission) and the Node allows them all without a password.

On a Node with full passwordless sudo, a `sudo` or `root` step runs without a person, including when the Node catches up after being away. A root check then runs as root at every check-in, so it must change nothing. Write the step the same way for both kinds of Node: `sudo -k -A -u root` works on each. Do not add or ask for a sudo rule to avoid a hold. That choice is the operator's.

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

The Agent lists policy without executing the command. A denial, a password requirement, an inconclusive listing or a missing answer holds the step and its consumers. Compare the numbered declaration with local policy, wait for the new capture scope at check-in and refresh with `handspike-hub node inventory node-a --refresh`. Plan again. The Agent checks again at apply. One-run approval cannot replace a standing rule. An `elevation: sudo` step that lists every command it runs through sudo needs no one-run approval where the Node allows them all, and runs in catch-up there. Elsewhere it stays held, even with one-run approval. An `elevation: root` step always needs one-run approval, unless the Node has full passwordless sudo.

When the command is dynamic, omit the list and let the script check. Use `sudo -k -A -u root` for a command that may need a password and handle errors explicitly.

## Require a fact

`needsFacts` lists inventory checks that must answer before the step plans. An unknown answer holds the step and everything that waits for it. Name a fact only on the first step that needs it, because the steps after it are held with it. A known `no` lets the step run its own check and install what is missing.

| Fact | Evidence |
| --- | --- |
| `git` | The system Git reports a version. |
| `xcode-tools` | The macOS developer tools include a compiler. |
| `homebrew` | A Homebrew installation is present. |
| `program:NAME` | An executable `NAME` is in `~/.local/bin` or on the account's `PATH`. |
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

- **Remove.** Set `state: absent` and give a `down`, on a step, a [repeat entry](#repeat-steps-for-each-entry) or a [recipe use](recipes.md#withdraw-or-remove). The check decides whether down runs. Only the declaration that manages a target removes it.
- **Withdraw.** Delete the declaration, or write `null` for an entry or use. The next plan has an operation that stops monitoring the step. It runs no Bash and leaves what the step made.
- **Declare a target once.** The plan refuses an absent step whose check, account and inputs equal a present step's, from any file, because its down would remove what the present step declares. It names both steps with their files and scopes. Handspike compares only the text: two steps that reach one folder through different spellings, such as `work/site` and `./work/site`, or through a path their Bash computes, look unrelated. Write each target one way, and keep native checks in every `down`.

## Keep the step monitorable

The Agent keeps a step's check and inputs to check for drift later. If a body or an input looks like a secret, the Agent leaves the step unchecked, and every plan shows it again. An input counts when its name contains a word such as `token`, `secret`, `password`, `passwd`, `api_key`, `credential`, `private_key`, `authorization`, `bearer`, `cookie` or `session_key`, in any case. Pass a file path under a plain name such as `TOOL_FILE`, and keep real secrets out of the checkout. An input cannot use a name that handspike or Bash sets for itself. Those include `HOME`, `PATH`, `PWD`, `IFS`, `SHLVL`, the `BASH_` names, `HANDSPIKE_ENV`, `HANDSPIKE_OUTPUTS`, `HANDSPIKE_STATE` and `SUDO_ASKPASS`.
