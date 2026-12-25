# Composing a Node's configuration

The Hub reads the Fleet checkout when it plans. Editing a declaration changes the
next plan for each Node that uses it. An edit alone starts no run on a Node that
is up to date. On a Node that an earlier apply left behind, also with only a
change held for sudo, the next report sends the routine part of the edit,
removals included. Edit a copy of the checkout, and move the edit over once you
have reviewed its plan.

An agent that writes the configuration can learn the recipe format from the
`handspike-recipes` skill. Run `handspike skills install --project` in the
checkout to install it for Claude Code and for agents that read `.agents/skills/`.

Work that must happen in order across Nodes, such as updating a server before
its clients, goes in a [procedure](procedures.md). A procedure's steps are
run when an operator starts it, and are not part of any Node's configuration.
A procedure can also [list declarations](procedures.md#roll-out-declarations-in-a-stage)
of this folder. An edit to a listed declaration starts no run and reaches
none of that stage's Nodes until the stage releases it.

Keep [additional accounts and SSH device keys](server-access.md) in a separate
server recipe. The Hub reads it only when an operator selects it with
`handspike-hub node access`. Ordinary applies never distribute these keys.

Handspike reads every key in the YAML files of the Fleet configuration as text,
spelled as the file spells it. `01` and `1` are two names, and `1` and `'1'` are
the same name, which one map cannot hold twice. A list, a map, a YAML alias or a
key with a tag other than `!!str` cannot be a key.

Values keep their YAML types, except that an alias to a key gives the key's text.
Quote a value such as `"0600"` that must stay text. A name written as a value,
such as a Node's `name`, a tag, a use's `recipe` or an input's `step`, also needs
quotes when it looks like a number.

Six explicit tags are refused on a value at any depth, however the file spells
them, because Handspike could lose the values they give: `!!omap`, `!!set`,
`!!binary`, `!!timestamp`, `!!merge` and `!!pairs`. The message names the file and
the tag. Write an ordinary map for `!!omap`, a list for `!!set`, and quoted text
for `!!binary` and `!!timestamp`. Remove `!!merge`. For
`!!pairs`, write each entry `x` that is not a map as `{x: null}`, then remove the
tag. A date without a tag, such as `2026-01-31`, is text.

Handspike reads these files as YAML 1.2, and refuses a file that a `%YAML 1.1`
line applies to, because YAML 1.1 gives the same text other values. There a plain
date is not text, `yes` is `true`, `0600` is 384, and a `<<` key merges the map it
names. Without the line `<<` is an ordinary key. Remove the line, write out the
entries that each `<<` key merged, then check the other values.

Numbers in names do not set the order of steps: an unquoted `10` can run before
`08`. A step that needs another must take its output or, in a recipe, name a
reference to it. To number steps for the reader, use names such as `step-01`.

## Check a folder before you plan

`node plan` needs the Hub's database and a Node that has reported. To check a
folder before any Node has paired, or an edit before you plan it, run:

```sh
handspike-hub fleet check --fleet "$checkout"
```

The check needs only the `handspike-hub` program and the folder. It opens no
database, calls no Hub or Node, and writes nothing. It composes every Node that
the folder declares, plans each one as if it had reported nothing, and reads
every procedure.

- **Refusals** are what the Hub would refuse, with the Nodes and procedures each
  affects. The check gives the first refusal of each Node and each procedure, and
  for a stage that runs steps, the first of each Node it selects. Fix them and
  check again, because a fix can uncover the next one. A refusal names its file
  where the check knows it. Some problems that show only once the scopes are
  combined, such as two tags that conflict, name the document or the declaration
  in its place.
- **Warnings** are declarations that the Hub accepts, and that the Nodes named do
  not get as declared: an apt package on a Mac, a file that is not UTF-8 text or is
  over 262144 bytes, a job for a named account without `availability: unattended`,
  a `checkInInterval`, a set of sudo or inventory checks or a set of captured paths
  out of bounds, or a first apply with more work than one run carries. A Node with
  a refusal gives no warnings until you fix it.
- **Not checked** lists what the check cannot see, and the stages of procedures it
  left out this time. It reads the rollout stages only once nothing else is
  refused.

The check exits 0 when nothing is refused, also when it warns, and 65 when
something is. The result is JSON on stdout.

A folder that passes can still have work held, or a plan refused, for what only a
Node can tell: its installed packages, facts, sudo rights and existing files. The
check also takes any value for a procedure's inputs, and does not read the
[server recipe](server-access.md). Review the plan before you apply.

## Select scopes with tags

A Node declares its tags in `fleet/hosts/<name>.yaml`. For example, this Node
inherits the Fleet defaults, the Debian scope and the editor and development scopes.

```yaml
name: node-a
os: debian
tags: [editor, dev]
```

| Scope, widest first | Folder in this example |
|---|---|
| Fleet | `layers/base/` |
| Operating system | `layers/os-debian/` |
| Each tag | `layers/tag-dev/`, `layers/tag-editor/` |
| Node | `layers/host-node-a/` |

A tag needs no registry or folder. The Hub considers each tag once. Tag order in the
Node file makes no difference. Where a list needs a stable order, visit tag names
in lexical order. Keep the source scope of composed values available for diagnosis.
A conflict names the scopes and the declaration that disagree.

Narrower values win, settings maps merge recursively and lists take a
union with explicit removals. See [files and links](files-and-links.md) for list
syntax and the rules for inheriting file content and mode. Two tags may agree or
supply different parts of a map. If they set the same single value differently,
the Node must settle that conflict explicitly. A tag cannot win by sorting last.
For example, when two tags disagree on `editor.theme`, put the chosen value in
`layers/host-node-a/variables.yaml`. An explicit Node choice can also settle
conflicting additions and removals of the same grant.

### Migrating roles

The Hub refuses old role configuration and names what to change. Move each
`layers/role-<name>/` to `layers/tag-<name>/`, replace the Node's `roles` with
`tags` (keeping existing tags), and retire the old `fleet/roles/` declarations.
For example, if `dev` sets `editor.theme` to `dark` and `editor` sets it to `light`,
choose explicitly in `layers/host-node-a/variables.yaml` even if the old role order
already gave the desired result.

```yaml
editor:
  theme: dark
```

Check the plans before applying.

## Share values

Put a map in `variables.yaml` in any scope. A variable's name is the path through
the map, joined with dots. Leaves are strings, finite numbers or booleans.
Use separate nested keys for each part of a name. An empty part or a dot within
a key is an error.

```yaml
editor:
  enabled: true
  theme: dark
tool:
  version: "2.1"
```

Compose the variables for the Node before substituting them. A reference like
`${editor.enabled}` that fills a structured value keeps the variable's type.
Inside text, including a template or an environment input, it supplies text.
Substitution happens once. Variable values are data and are never evaluated as
expressions. Write `$${HOME}` for literal `${HOME}` in a field that supports
substitution. A missing reference fails planning and identifies the variable
and the declaration that uses it.

Fleet variables work in rendered JSON and TOML values, file modes and link
targets, shared setting values, standalone and repeated step inputs, and
[repeat entry](#repeat-steps-for-each-entry) values. They also work in the
`with` text of a top-level [recipe use](#use-a-recipe) and its additions.
Inside a named recipe, `${name}` names a recipe input. In a
[procedure](procedures.md) step's environment input, `${name}` names a
procedure input, or a fleet variable when the procedure declares no input of
that name. After substitution the
normal rules for that field still apply. Names, selectors, grants, and Bash
source stay literal. So do destination paths, except in a named recipe, where
a destination can name a recipe input. There are no conditional expressions.

Text supplied under `files/` stays literal unless a scope opts in for that
destination in `files.yaml`. For example, use the following declaration
with a file at `files/.config/tool/version` containing `${tool.version}`.

```yaml
"~/.config/tool/version": {template: true, mode: "0600"}
```

The template flag applies to plain text. It can stand alone or accompany a mode.
It inherits independently like a mode. A narrower scope can turn it off with
`template: false`. A link or absence clears it.

A narrower scope's file replaces a wider one whole. To build one file from pieces
that several scopes supply, make it a template in the base scope with one variable
per piece, each with an empty default. A scope adds its piece by setting the
variable, and the piece goes when the scope no longer applies. The
`handspike-recipes` skill shows this for shell startup files in
[`references/shell-and-git.md`](../apps/handspike/skills/handspike-recipes/references/shell-and-git.md),
with a line that loads the file from `~/.zshrc` or `~/.bashrc` and a step that
sets single Git keys, so that both files stay open to other programs.

## Grant apply

A scope can supply a list in `grants.yaml`. For example, `[apply]` gives each
matching Node the `apply` grant so its CLI can apply its own plan. A narrower
scope can remove that grant with `["!apply"]`. The existing `grants` field in a Node's file
still contributes at Node scope. For example, `grants: ["!apply"]` there settles
a disagreement between two tags by removing the grant. Contradictory directions
within a scope are invalid, including a Node file and its
`layers/host-<name>/grants.yaml` giving opposite directions. Only `apply` is
supported. Read requests for the caller's own Node still need no grant.

The Hub uses the effective grants from the checkout on each request. A removed
grant takes effect on the next request. Invalid configuration never grants access.

## Schedule jobs

Declare recurring commands in [jobs.yaml](scheduled-jobs.md), or in a
[named recipe](#schedule-a-job-from-a-recipe). Apply changes
explicitly, including removal after withdrawal. Check [job status and history](activity.md#check-a-scheduled-job)
on the Hub.

## Manage packages

Use [packages.yaml](packages.md) to manage Homebrew formulae, casks and taps
on macOS, mise tools on macOS and Linux, and apt packages on Linux. apt
changes need sudo: by default the Hub holds them until you
[authorize one apply](#authorize-one-apply), unless the Node has
[full passwordless sudo](#use-full-passwordless-sudo). The Hub plans each package
manager's setup from inspection and the Agent's package observations, and
uses those observations to plan changes. Run `handspike state` to see
installed versions, available updates and undeclared items.

To [schedule package upgrades](packages.md#schedule-package-upgrades),
apply `autoUpdate: true` on each eligible item. A Node may set
`packageUpdateInterval` in its own file in whole seconds. The default
is one day. Apply any change to the interval or permission list.

## Manage a shared setting

Use `keys.yaml` for keys in JSON, TOML and YAML files. Each declaration has a
unique name. Its `key` lists the actual keys from the root down, so a key that
contains a dot stays one part. Scopes contribute to the same declaration by name.
Each of `path`, `format`, `key` and `hold` takes a single value. A narrower scope
wins, and two tags that disagree need a Node override. The same rule applies
to a scalar `value`. A map `value` merges recursively and a list `value` takes
the union with removals described in [files and links](files-and-links.md).

```yaml
color-scheme:
  path: ~/.config/editor/settings.json
  format: json
  key: [display, theme]
  hold: enforce
  value: "${editor.theme}"
extra-plugins:
  path: ~/.config/editor/settings.json
  format: json
  key: [plugins]
  hold: contain
  value: [format]
```

The path must be under `~/`. Use one format (`json`, `toml` or `yaml`) per file.
For example, a tag can extend `extra-plugins` above with just `value: [lint]`
to keep both `format` and `lint`. After composition, two declarations in the same
file cannot target the same key or a key and its ancestor.
A file managed by key cannot also be a managed whole file,
link or removal, or sit beneath a declared link. The Agent backs up a changed
file and protects concurrent saves as described in [files and links](files-and-links.md).
It preserves unrelated content, comments and formatting. If it cannot edit a
document unambiguously it reports why and leaves the file alone.

The settings files of agent harnesses such as Claude Code and Codex are a common case.
The `handspike-recipes` skill shows single settings and MCP servers for them, and a
Claude Code plugin pinned to a commit, in
[`references/harnesses.md`](../apps/handspike/skills/handspike-recipes/references/harnesses.md).
Skills for those harnesses, from a repository pinned to a commit or from the fleet's
own files, and their instructions files are in
[`references/agent-skills.md`](../apps/handspike/skills/handspike-recipes/references/agent-skills.md).

| Hold | Effect |
|---|---|
| `enforce` | Set the value and correct later changes. |
| `default` | Set a missing key. Keep a different existing value and report it as a difference without treating it as drift. |
| `contain` | Keep the requested list elements or map entries present alongside other writers' entries. |

A matching entry that was already there remains someone else's. A conflicting
map entry under `contain` stays intact and produces a conflict unless the Agent
added it and can still verify its last write. A list that already contains a
requested element needs no additional copy.

Only managed keys, their status and the evidence needed to track ownership enter
the report. The Agent keeps ownership across restarts. Withdrawing a declaration
removes only additions it can still identify and verify. It leaves pre-existing
keys at their current value, preserves later outside edits and retires monitoring
for the withdrawn key. Losing evidence never grants permission to delete.

A refused edit leaves earlier monitoring state intact. The next plan must account
for a missing or outdated check even when the value already matches. Establishing
a check on a matching value grants no ownership.

## Run script steps

A script may list the [inventory checks](machine-inspection.md#select-checks)
it needs under `needsFacts`. A missing or inconclusive answer holds the step
and its consumers. A known negative result lets the step run its own check
and install what is missing.

Use `scripts.yaml` for named Bash steps. A narrower scope replaces a step as a
unit by name. This example keeps a version in one file and gives
its location to a second step on the same Node.

```yaml
version:
  inputs:
    VERSION: "${tool.version}"
  outputs: [location]
  check: |
    file="$HOME/.tool-version"
    test -f "$file" || exit 1
    printf '%s' "$file" > "$HANDSPIKE_OUTPUTS/location" || exit 3
    current=$(cat "$file") || exit 3
    test "$current" = "$VERSION" || exit 2
  apply: |
    printf '%s\n' "$VERSION" > "$HOME/.tool-version"
view:
  inputs:
    SOURCE: {step: version, output: location}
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

Editing the checkout alone starts no run. If an earlier apply left the Node
behind, the Hub plans again from the current checkout when it finishes that
apply. New or edited routine steps can run then without another apply request.
A step that a procedure's stage lists is the exception: it waits for
[that stage to release it](procedures.md#what-a-listing-holds).

Set `changesNetwork: true` on a step whose apply or down affects connectivity.
The Hub shows the checks and requires a reviewed digest. See
[network changes and recovery](network-recovery.md) before applying.
A failed network check suspends later work until verification and fresh approval.

The Agent runs each step's check, apply and optional down with non-login Bash
by default as the managed account, from its home directory, with explicit
environment inputs and [the Agent's `PATH`](#where-a-script-finds-programs). Bash source
stays literal. Validate Bash syntax before interpreting a check's exit code.
Checks must be safe to repeat without changing the managed state.

Each check, apply and down also gets `HANDSPIKE_STATE`, set to the step's
declared state, `present` or `absent`. A check during a drift pass gets
`present`, because the Agent monitors only present steps. A step that has
nothing to do on some Nodes, such as one a variable turns off, can exit 0 when
`HANDSPIKE_STATE` is `present` and 1 when it is `absent`, so it settles under
either declaration without running its apply or down.

| Check exit | Meaning | `state: present` (default) | `state: absent` |
|---|---|---|---|
| 0 | Settled | Keep | Run down |
| 1 | Absent | Run apply | Keep |
| 2 | Present, needs an update | Run apply | Run down |
| Other | Check failed | Fail | Fail |

Translate command errors explicitly so they cannot be mistaken for 1 or 2.
A failed launch, signal or [timeout](#what-happens-at-the-limit) fails the step. After a successful apply
the check must return 0. After a successful down it must return 1. Absence
requires a `down` body. As long as the absence declaration remains, each operator
plan shows the check that the next apply will perform.

Removing a declaration leaves its resources in place. If the Agent still monitors
the step, the next plan shows an operation to stop monitoring it. Applying that
operation forgets the check without running Bash or calling `down`.

Set `checkTimeoutSeconds` (default 30) and `changeTimeoutSeconds` (default 600)
to positive whole seconds to change the limits. The change limit applies to
each apply or down. A check during a drift pass also respects the remaining
time in the pass. A stalled check must leave later check-ins able to run.

#### Where a script finds programs

A script that runs as the managed account searches the Agent's `PATH` and then
`~/.local/bin`. So it finds every program that a
[`program:NAME` fact](machine-inspection.md#select-checks) reports. When both
hold a program, the script takes the copy on the Agent's `PATH`. A program that
Handspike itself looks up by name as the account comes from `~/.local/bin` first.
A home directory whose path holds a colon adds no folder, because `PATH` would
read it as two.

To choose a copy in a script, give its full path or put its folder at the start of
`PATH`. A folder that a script adds to the end is searched after `~/.local/bin`.
In the same way, `command -v tool || echo /folder/tool` gives the copy in
`~/.local/bin` when there is one, and `. file` finds a `file` there before one
in the working folder. Write `. ./file`.

A script that runs as root gets the `PATH` that sudo sets. Where the sudo rules
set no `secure_path`, as on macOS by default, sudo passes on the caller's `PATH`
instead. A root step then gets the Agent's `PATH` without the added folder. A sudo
call inside a managed-account script passes on that script's `PATH`, which ends
with `~/.local/bin`. Give the full path of a program that such a call runs. That
program can still start others by name from the same `PATH`. To limit them to the
system folders, set `PATH` for the call:
`PATH=/usr/bin:/bin:/usr/sbin:/sbin sudo -k -A -u root /full/path/program`.

#### What happens at the limit

At the limit, Handspike stops the script and every program it started, and
the step fails. This holds for a step with `elevation: root` too, also under
a one-run sudo password: a launcher that runs as root enforces the limit. The
detail reads `apply timed out at its limit of 600 s, and was stopped`.

Handspike stops the programs it finds in the script's process group or below
the script in the process tree. It cannot find a program that detached itself
as a daemon, or one that a service manager started. Such a program goes on.

A step's outcome is **unknown** when Handspike cannot tell that everything it
found has ended. That happens in these cases:

- **The script runs sudo itself**, as a step with `elevation: sudo` does. The
  managed account cannot stop a command that runs as root, so a command that
  is still running at the limit goes on. To have the limit stop it, use
  `elevation: root`.
- **Something ended sudo or the launcher early**, such as a signal. To tell
  this apart, Handspike shows a script's own exit of 128 or more as 125, which
  is a plain failure. Handspike itself ends a sudo or a launcher that still runs
  15 seconds after the limit, as behind a sudo that is slow to start.
- **The Agent stopped during the step.** A script can outlive the Agent. A
  root script then still ends at its own limit.
- **The Node has no `/bin/ps`**, or hides other accounts' processes from the
  managed account.

A package change that reaches its time limit also has an unknown outcome,
because Homebrew, mise or apt can leave a program running.

After an unknown outcome in a pushed run, the rest of that run is skipped, and
the Hub starts no catch-up for the Node until an operator applies again. The same
holds for a package or a schedule change that was cut off. A cut-off file, link,
setting or step move holds nothing, and a later report finishes it.
Check the Node first. When nothing of the step still runs, apply again. That
apply can run the step again. Apply also when the plan is empty or holds
everything: the apply tells the Hub that you checked the Node. A run of a
procedure does not, unless [that procedure](procedures.md#what-stops-a-procedure)
left the outcome unknown.

The Agent's own work goes on:

- **Scheduled upgrades and installed jobs** run under their own permission. An
  upgrade whose own outcome is unknown [waits for an
  apply](packages.md#when-an-upgrade-has-an-unknown-outcome). It does not hold the
  Hub's catch-up.
- **Drift checks** change nothing and run again at each pass. A check that hangs
  in sudo can therefore start again beside itself. Use `elevation: root` so that
  its limit stops it.

### Choose the account for a step

Set `elevation` on the step in `scripts.yaml`. A narrower scope replaces the
whole step, so omitting the field there restores the default.

| Mode | Change | Check |
|---|---|---|
| `user` (default) | Managed account | Managed account |
| `sudo` | Managed account, with individual sudo calls | Managed account |
| `root` | Root | Root unless the step sets `checkAs: user` |

Use `sudo` when the program needs the managed account's files and only some
commands need privilege. In a script, use `sudo -k -A -u root` for those
commands. The `-k` ignores cached authorization and avoids updating it. The
`-A` selects the password helper. The `-u root` names root, because a
`runas_default` in the Node's sudo rules otherwise chooses the account. Use
`root` only when the entire step should run as root. The working directory
remains the managed account's home. Sudo sets the root environment, including
its own rules for `HOME` and `PATH`. Handspike supplies explicit inputs and the
check's output directory to Bash.
Reserve `SUDO_ASKPASS`, `HANDSPIKE_ENV`, `HANDSPIKE_OUTPUTS` and
`HANDSPIKE_STATE` for Handspike.

```yaml
shared-directory:
  elevation: root
  checkAs: user
  check: 'test -d /opt/example'
  apply: 'install -d -m 755 /opt/example'
```

Only a root step can set `checkAs: user`. It affects the initial check, verification
after apply or down, and monitoring. A scheduled check has no authorization.
Without [full passwordless sudo](#use-full-passwordless-sudo), a root check, a
check that asks the helper for permission, and a consumer
missing a fresh result are unchecked. Translate other permission errors to a
check failure explicitly. An exit of 1 still means absence. Removing a step
forgets its check without sudo. If a scheduled root check cannot run, the
next ordinary plan still shows the step as needing sudo. Use `checkAs: user`
when the managed account can verify the result on its own.

### Use full passwordless sudo

A Node has full passwordless sudo when its sudo rules let the managed account
run every command as root without a password, as
`user ALL=(ALL) NOPASSWD: ALL` does. `Defaults !authenticate` gives the same to
a rule for every command that has no `PASSWD` tag, with one exception: a step
that lists its commands under `passwordlessSudo` stays held there, because the
Agent cannot verify a single listed command under that setting. The operator
sets these rules on the Node.
On such a Node, work that needs root waits for nobody:

- Steps with `elevation: sudo` or `root` and apt changes run without one-run
  authorization. The plan sends them as routine work, so they also run when a
  Node that was away catches up, and a failure leaves independent work running.
- System schedules need no password either, but every
  [schedule change](scheduled-jobs.md#choose-the-account-and-approve-changes)
  stays attended: an operator starts it, catch-up leaves it, and its failure
  stops the run. A job for another account still needs `--approve-jobs`.
- A [network change](network-recovery.md) stays attended and still needs its
  reviewed digest.
- apt items with `autoUpdate: true` [upgrade on schedule](packages.md#schedule-package-upgrades).
- Each scheduled check-in runs a root step's check as root, so the step
  reports drift. Such a check must change nothing, because it runs at every
  check-in, and sudo may log each one. Set `checkAs: user` to keep a check out
  of root.

The Hub asks the Agent at check-in whether the Node has full passwordless sudo
when the Node's configuration has work that needs root, when a
[procedure](procedures.md) that selects the Node has an elevated step, when a
system schedule is installed there, and when earlier work was found to need sudo. The Agent answers from
sudo's own list of rules, without a prompt and without running anything as
root. `handspike-hub node inventory node-a` shows the answer as
`fullPasswordlessSudo`: `allowed`, `password-required`, `denied` or `unknown`.
Only `allowed` releases work. `denied` means that the rules allow certain
commands without a password and no others. The Agent answers `unknown` when it cannot list the
rules, and when a rule carries a condition it does not interpret, such as a
negated command. After changing the rules, or declaring the first work that
needs root, let the Agent check in, run
`handspike-hub node inventory node-a --refresh` and plan again.

The Agent reads the rules again just before an elevated step, a system schedule
or a scheduled apt upgrade. If the answer is no longer
`allowed`, the operation fails as needing sudo before its body or check runs,
and later plans hold it. Once the Node allows it again, the next apply an
operator starts runs it without a password. Catch-up leaves it to that apply.
When the operation completes there, it is ordinary work again. For an apt change
in an apply the Agent leaves this last check to sudo, which refuses `apt-get`
before it changes anything. A `user` step that calls sudo itself learns the
answer from that call, partway through its body.

To be asked again before work runs as root, change the Node's sudo rules.
Handspike has no setting that holds this work on a Node with full passwordless
sudo.

### Check existing passwordless sudo permissions

An Agent runs as the managed account. Pairing works without sudo, leaves
local privileges unchanged and adds no CLI grants. An operator prepares
any standing permissions separately on the Node. Neither the Agent nor the
Hub installs rules for the Agent. Keep accounts, keys, SSH service changes
and sudo policy under the operator's control and outside the Agent’s rules.
Use a trusted, root-owned executable with fixed arguments and no writable
code or configuration that could turn the command into a general shell.

Server-pattern `node adopt` refuses any passwordless (`NOPASSWD`) rule for the managed account, so the operator must remove those rules before adopting that Node again.

For a Node whose rules allow only certain commands, a step may require one or
more existing passwordless commands. For example,
an operator who already permits the managed account to refresh the public
index as root can declare that requirement on a user step.

```yaml
public-index:
  passwordlessSudo:
    - command: /usr/local/sbin/refresh-index
      args: [--index, public]
  check: test -f /var/lib/example/public.ready
  apply: /usr/bin/sudo -k -n -u root -- /usr/local/sbin/refresh-index --index public
```

Use an absolute command path and an explicit list of literal string arguments
in order. Write `args: []` for none. Variables, globs and shell syntax do not
expand here. Use only public single-line values. They travel in the Agent's
capture scope and can appear in local process listings and sudo logs.
A step can list up to 16 commands and 16 KiB of JSON. If the combined list
of distinct checks for a Node exceeds either limit, the Hub warns and
withdraws those checks while continuing ordinary inventory. The commands that
[procedures](procedures.md) list for the Node join that list only when they fit
in it, so they never withdraw the checks of its own configuration.

The paired Agent asks system sudo to list policy without a prompt or cached
authorization. Listing never executes the named command. The Hub plans
offline from the latest inventory. A changed command or argument needs a
matching observation. The plan holds the step and its consumers when the
rule denies the command, requires a password, cannot be verified, or has
no current answer. Independent work can continue. The reason identifies
the step and the declaration by position, starting at 1.

Compare the declaration with the command in the script and the rule for
the managed account. As that account, inspect the matching rule with
`sudo -k -n -ll -u root -- /usr/local/sbin/refresh-index --index public`.
A successful listing alone does not prove passwordless access. Look for
`!authenticate` on the matching entry. Older sudo may print only the command
or misread its arguments. In that case inspect `sudo -k -n -ll`. Handspike
recognizes simple literal root rules there and leaves ambiguous cases
unverified. If listing itself needs a password or sudo is unavailable,
investigate locally. After correcting a mismatch, let the Agent receive
the new scope at check-in, run `handspike-hub node inventory node-a --refresh`
and plan again.

The Agent checks again before the initial check, the change and verification.
A revoked or unverifiable rule fails the operation before that body runs.
The declaration neither executes a command nor limits what a trusted script
can ask sudo to do. Local policy decides every call. Use `-k -n` in the body
for a passwordless command. A one-run authorization cannot satisfy
a missing standing rule.

An `elevation: sudo` step that lists its commands this way runs without one-run
authorization when the Node allows all of them. The plan sends it as routine
work, so it also runs in catch-up, and a failure leaves independent work
running. On a Node that does not allow all of them the step stays held, even
with one-run authorization. List every command the step
runs through sudo. One that the list leaves out can ask for a password partway
through the step. An `elevation: root` step runs its whole body as root, so
only full passwordless sudo releases it.

For a dynamic command, omit the declaration and check inside the script.
Use `sudo -k -A -u root` to let the helper report a need for authorization.
Translate other unexpected failures to an explicit error exit, especially in a check.
Handspike reports the phase and exit without copying script output.

### Authorize one apply

Review the plan and the programs it can run. Authorization covers the entire
selected run, including programs that first ask for sudo during that run.
Trust the Fleet configuration, the managed account and its programs before
authorizing. The Hub sends the password to the Agent only in a run call over the
Agent connection, which is encrypted and carries the Hub’s credential for that Agent.

Have your password source write one nonempty UTF-8 line to a pipe, at most
255 bytes excluding an optional LF or CRLF. Embedded CR, LF and NUL are
invalid. Pipe it to one of these commands.

```sh
handspike apply --sudo-stdin --yes
handspike-hub node apply node-a --sudo-stdin --yes
```

The CLI acts on its own Node with the `apply` grant. The Hub command uses
the operator's existing access. It needs the Hub to be serving, and the serving
Hub plans from the checkout `serve --fleet` was started with. Neither accepts a password argument. MCP
can plan and push ordinary work and returns the next command when needed.
To review the authorized plan before supplying a password, run
`handspike plan --sudo` or `handspike-hub node plan node-a --fleet ./checkout --sudo`.
Both return a digest without reading a password or pushing work. Pass that
digest to the corresponding apply command with `--digest` to approve only
the plan you reviewed. An ordinary plan digest cannot approve an authorized
push. If the selection, state or authorization choice changed, review the
new plan before trying again.

The Hub checks the Agent's support before sending the password. The Agent
validates once with `sudo -k -A -u root -v` before starting any operation. A check
that never calls the helper cannot confirm the password. On a Node with full
passwordless sudo the Agent skips this and never uses the password. Anywhere
else the run then goes ahead without the password, so one that a run does not
need never stops it. Work that does need a password fails as needing sudo
before its body runs, and its detail says that the password could not be
confirmed. If that happens, check the account's `verifypw` option in the sudo
rules. Authorized runs require the system sudo, Perl with Socket and POSIX, and ps on Debian or
macOS. The helper checks the local socket peer and the process ancestry.
Sudo policy still controls each command. Use the normal per-terminal or
per-parent sudo timestamps on these Nodes. Avoid shared global timestamps
and programs that establish reusable sudo sessions. A program that prompts
on a terminal, reads stdin itself or opens a graphical dialog may never
reach the helper. Its failure or timeout alone does not establish a need.

| Exit | What happened | What to do |
|---|---|---|
| 80 | `needs-sudo`. Known work and its dependents waited, or a program requested sudo during the run. Independent work may have completed. | Read the plan, then authorize the next apply. |
| 81 | `sudo-password-refused`. All operations were skipped. | Check the password source before making a new request. |

An unavailable validation program also stops the run before changes. Read the
operation details with `handspike state --run <run>`. A discovered need stays
with that Node, formula and subject across restarts. Reports can advance
independent work. The discovery clears when the work completes in an authorized
run, or in an apply an operator starts after the Agent has reported full
passwordless sudo. A declared
need stays in the recipe. A known need that waits for authorization is attended,
so its failure in an authorized run stops all remaining work. A need that the
Node's own sudo rules meet is routine. No later run or check-in receives
the password.

### Pass a result to another step

Each check gets a fresh directory named by `HANDSPIKE_OUTPUTS`. Write one text
file per declared output, using the output name as the filename. Output names
must start with an ASCII letter or underscore and contain only ASCII letters,
digits and underscores. Reject invalid names before apply. The Agent reads
the file as the managed account, including any final newline. A root check
must leave each declared output readable by that account. Use `printf '%s'` to omit it. Output values travel as environment
inputs and stay out of reports, history and stored checks. The Agent cleans up
the temporary directory on success and failure. A missing required output
fails the consumer before it runs, unless the consumer is absent and its
producer is already absent, as described below.

An Agent that is killed while a check or a procedure action runs can leave the
directory behind in the managed account's home folder. Its name is `.handspike-`
and six letters or digits, with no second hyphen, such as `.handspike-MvfK8F`.
That account and root can read it, so write no secret as an output. To delete
it, wait until no run is in progress, stop the Agent, and delete that one folder
by its full name. **Do not delete a folder with a second hyphen in its name**,
such as `.handspike-ba67a16499c753f7-0oP16A`. It can hold the only copy of
[a file that someone saved during a change](files-and-links.md#a-crash-or-power-loss-during-apply).

A reference such as `{step: version, output: location}` orders the producer
before the consumer. Reject unknown steps, undeclared outputs and cycles before
apply. Use fresh outputs from the check that found the producer settled or from
verification after it changed. A step's own down can also receive its declared
outputs from the check that returned 0 or 2, under their names as environment
variables. Reject collisions with its other inputs. Use names that Bash leaves
unchanged. Handspike rejects reserved names such as `IFS` and `SHLVL` for inputs
and for outputs passed to a down.

A present step cannot take an output from an absent step, and planning refuses
it. When a consumer and its producer are both declared absent, the consumer is
removed first. The plan shows one more line for the producer, which reads its
outputs with its check. The read keeps the outputs when the check exits 0 or 2,
because under absence both mean the producer is still there. Then the consumer
runs its check and, if needed, its down with those outputs. Only after that
does the producer run its own check and down. If the read or the consumer
fails, the producer's down does not run.
When the read finds the producer already absent (exit 1), each absent consumer
completes without running its Bash, and the run detail names the absent
producer. A consumer whose producer is gone has nothing left to aim its down
at. Such a consumer counts as absent for its own consumers too, so in a chain
of absent steps, everything downstream of an absent producer completes the
same way, each naming its own producer. If something the consumer placed outside the producer is still there, such
as a record naming the producer's folder, remove it by hand. The Agent cannot
reach it.

A later check-in rechecks the steps the Agent monitors in dependency order,
using fresh outputs. A monitored step that no longer meets its declaration
reports drift. A check that cannot run reports the lack of a result.

To monitor a step, the Agent must be able to keep its check and inputs unchanged.
If [redaction](activity.md#read-what-a-run-changed)
would change that record, the Agent leaves the step unchecked. It cannot report
drift for the step, and each new plan shows the check again. This can happen
when a check contains sensitive text, a value looks like a credential, or an
input name contains a word such as `token`, `password` or `cookie`. For example,
if the input holds an ordinary file path, use a name such as `TOOL_FILE`
instead of `API_TOKEN_FILE`. Keep actual secrets out of script declarations.

Once the Agent verifies absence, it retires that step's drift check.
Recreating the resource alone produces no drift report for that step. The next
apply still checks the explicit `absent` declaration before deciding whether
to run `down` again.

### Declare a target once

Only explicit `state: absent` on the declaration that manages a target removes
it. Deleting a declaration only stops monitoring it, and its resources stay.
Cleanup of shared state needs evidence of ownership, so planning refuses an
absent step whose check, check account and inputs equal those of a present
step. Both manage one target, and the absent step's down would remove what the
present step still declares. This holds across `scripts.yaml`, repeat entries
and recipe uses, and the refusal names both steps with the file and scopes of
each:

```text
the Fleet configuration is invalid: step workspace.retire.clone, from repeats.yaml workspace.entries.retire in host-node-a, is absent, and step workspace.keep.clone, from repeats.yaml workspace.entries.keep in host-node-a, is present with the same check, account and inputs. Both manage one target, so the down of workspace.retire.clone would remove what workspace.keep.clone declares. Declare the target once: withdraw one of them, or declare both absent. Fix the file and run handspike again.
```

An input that takes another step's output counts by what that producer
checks. Handspike compares only what the declarations say. Two steps that
reach one target through different text, such as `work/site` and
`./work/site`, or through a path that only their Bash computes, look
unrelated, and the plan cannot see that they collide. Give each target one
spelling in one declaration, and keep the native checks in each `down` that
protect what it removes.

## Repeat steps for each entry

Use `repeats.yaml` to declare a group of script steps once and place it for
each entry of a list, such as each workspace a Node holds. A repeat names its
inputs and its steps. Each entry supplies a value for every input. This example
places two checkouts with the same two steps.

```yaml
# layers/base/repeats.yaml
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

```yaml
# layers/tag-dev/repeats.yaml
checkout:
  entries:
    tool:
      dir: "${checkouts.root}/tool"
      remote: "https://example.com/org/tool.git"
    site:
      dir: "${checkouts.root}/site"
      remote: "https://example.com/org/site.git"
```

Each entry becomes ordinary script steps named `<repeat>.<entry>.<step>`, here
`checkout.site.clone`, `checkout.site.hooks`, `checkout.tool.clone` and
`checkout.tool.hooks`. Each has its own plan line, check, drift report and
[change-log entry](activity.md). Entries are placed in name order, and the steps
of each entry keep their dependency order. A step that another step depends on
still runs first, so a `scripts.yaml` step that takes a repeated step's output
can move that step ahead of earlier entries. The names of repeats, entries, steps
and the inputs a repeat declares use only ASCII letters, digits, `-` and `_`,
and a repeat's input cannot be named `state`. A step's environment inputs and
outputs follow the rules for `scripts.yaml`.

A step in a repeat takes every field a step in `scripts.yaml` takes, with two
differences:

- `{entry: <input>}` as an environment input passes the entry's value for one of
  the repeat's declared inputs.
- `{step: <name>, output: <output>}` names another step of the same repeat, and
  the reference resolves to that step in the same entry. A step in `scripts.yaml`
  can still take an output from a repeated step by its full name, such as
  `{step: checkout.tool.clone, output: path}`.

An entry's values are text. A value can use variables, which are substituted
once, before the value reaches a step. The value reaches Bash only through the
step's environment inputs. Bash source stays literal.

### Compose repeats across scopes

A scope's `repeats.yaml` can declare a repeat's `inputs` and `steps`, add
entries, or both. The `inputs` and `steps` compose as one unit, like a script
step: a narrower scope replaces them, and two tags that declare them differently
need a Node override. Entries compose by name. A narrower scope replaces an
entry as a unit, and two tags that disagree about an entry need a Node override.
Write `null` to withdraw an entry.

```yaml
# layers/host-node-a/repeats.yaml
checkout:
  entries:
    site: null
```

Withdrawing an entry is the same as removing its steps from the Fleet
configuration. Its resources stay in place, and if the Agent still monitors
the steps, the next plan shows operations to stop monitoring them. When the
same edit adds an entry whose steps are identical under new names, the plan
[moves](#name-a-combination) their checks instead. To remove what an entry
placed, [declare it absent](#remove-an-entry).

### Remove an entry

Set `state: absent` on an entry to remove what it placed. The entry keeps its
values, because each step's down works on them, and it follows the input rules
of a present entry. Every step of an absent entry becomes an absent step, so
each needs a `down`. Planning refuses an absent entry with a step that has no
`down`. The refusal names the step and says to give it a `down`, or to
withdraw the entry with `null` to leave its resources in place.

```yaml
# layers/host-node-a/repeats.yaml
workspace:
  entries:
    site:
      dir: "${workspaces.root}/site"
      remote: "git@example.com:org/site.git"
      state: absent
```

A narrower scope replaces an entry as a unit, so a scope that removes an entry
on some Nodes restates its values. An absent entry whose steps manage what a
present entry declares, such as a second entry with the same `dir` and
`remote`, is [refused](#declare-a-target-once) before apply. To remove it from every Node that holds it,
add `state: absent` where the entry is declared. The steps of an absent entry
run their downs consumers first, as [absent steps in
`scripts.yaml`](#pass-a-result-to-another-step) do. Keep the absence declared
until every Node that held the entry has applied it, including Nodes that were
offline. After that, delete an entry that is absent where it was declared. An
absent entry in a narrower scope overrides a broader scope's present entry, so
deleting it would bring the present entry back. Replace it with `null` instead,
which keeps the broader entry withdrawn on those Nodes.

Planning fails and names the repeat and entry when:

- the name of a repeat, entry or step, or an input the repeat declares, uses a
  character other than ASCII letters, digits, `-` and `_`, or the input is named `state`,
- an entry leaves out a declared input, or supplies one the repeat does not declare,
- an entry sets `state` to something other than `present` or `absent`,
- an absent entry has a step with no `down`,
- a step uses `{entry: <input>}` for an input the repeat does not declare, or
  names a step that is not in the repeat,
- a scope gives entries, or withdraws one, for a repeat that no scope declares steps for,
- a repeated step's full name is also a step name in `scripts.yaml`.

### Place workspaces

Handspike has no built-in workspace. The fleet decides what a project on a Node
includes: a checkout, a toolchain, an editor registration, or only some of
them. The operator creates the project in the first place, with its repository
and initial files. One way to place projects is a repeat entry per checkout, as
the `handspike-recipes` skill shows in `references/workspaces.md`, where every
entry gets the same Git, mise and T3 Code steps. When projects need different
parts, [compose named recipes](#compose-named-recipes) instead.

The example clones a missing repository with the managed account's Git setup.
It reuses an existing checkout when one of its local remote URLs matches the
declaration. It leaves branches, remotes and local changes alone. A failed
checkout leaves the check unsettled until the operator repairs it.

The next step trusts the workspace's mise configuration and installs missing
tools. It excludes parent directories from configuration lookup. Only declare
workspaces whose contents you trust.

For a fleet that uses T3 Code, the example includes an optional registration
step. On Nodes that opt in, the operator prepares a read-only curl client for
the managed account's local T3 Code server. The check reads the project list
and matches the exact workspace folder. The apply adds a missing project
through the T3 Code CLI. Withdrawing an entry stops monitoring the workspace
and leaves its checkout, trust, tools and project in place.

Declaring an entry absent removes the workspace only when its files and
commits are safe. The T3 Code project is removed without its threads, and mise
trust is revoked. A project that still has threads stays. The tools stay
installed, because other workspaces can share them. The checkout goes last,
only after both of those steps succeed, and only when it has no local changes,
no untracked or ignored files, no stashes, no other worktrees, and no commit
that is missing from the checkout's own remote-tracking branches. Otherwise the
step fails and leaves the checkout in place. The run reports only the down's
exit, because Handspike does not copy script output; the `handspike-recipes`
skill lists the Git commands that show what blocks it. The check
never fetches, so a commit counts as pushed when the last fetch recorded it.
A commit counts wherever a local ref holds it, a tag included. Nothing else in
the checkout's Git folder is checked: a local tag on a pushed commit, local Git
configuration and hooks go with the folder. Push or copy them first.

Give each workspace one entry. Planning refuses an absent entry with the same
`dir` and `remote` as a present one, naming both entries. The example's steps
receive the folder only as text, so Handspike cannot tell that `work/site` and
`./work/site`, or a symbolic link to the folder, name one checkout. An absent
entry spelled that way would revoke the trust and the T3 Code project of the
present entry, and its clone down still deletes a clean, pushed checkout. Write
each `dir` the same way everywhere, and declare the entry absent only where no
other entry names its folder.

[The rig proof](../packages/test-rig/README.md#prove-workspace-placement)
places two workspaces on a disposable Debian Node with its own T3 Code server.

## Compose named recipes

Use `recipes.yaml` to name a combination of script steps, packages, files,
links, shared settings and scheduled jobs once and use it for several projects, each with its own
additions. A scope's `recipes.yaml` holds
`recipes`, the named recipes, and `use`, the uses this Node places. Every name
here belongs to the fleet. Handspike has no built-in checkout, directory,
editor or toolchain recipe.

This Node keeps a Python API and a Rust CLI. It registers the API and an
existing notes folder with an editor, and leaves the CLI out of the editor.
Set `projects` and `documents` to absolute paths in the fleet variables.
Install the tools on the managed account's PATH. Prepare curl and jq with
the [read-only T3 Code client](../apps/handspike/skills/handspike-recipes/references/workspaces.md#register-a-t3-code-project).
The API includes a current `uv.lock` and the CLI pins its toolchain in a
toolchain file. The checks recognize the drift messages from uv 0.14.0 and
rustup 1.29.4. Any other failure leaves the result unknown.
The Git check requires an exact match with a local remote URL. An unfinished clone keeps its marker and blocks dependent steps until the checkout is repaired.

```yaml
# layers/base/recipes.yaml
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
  development-project:
    inputs: [path, remote]
    use:
      source:
        recipe: git-checkout
        with: {path: "${path}", remote: "${remote}"}
    expose:
      source: source.directory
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

```yaml
# layers/tag-dev/recipes.yaml
use:
  api:
    recipe: development-project
    with: {path: "${projects}/api", remote: "https://example.com/org/api.git"}
    compose:
      env: {recipe: uv-environment, with: {directory: {ref: source}}}
      editor: {recipe: t3-project, with: {directory: {ref: source}}}
  cli:
    recipe: development-project
    with: {path: "${projects}/cli", remote: "https://example.com/org/cli.git"}
    compose:
      tools: {recipe: rustup-toolchain, with: {directory: {ref: source}}}
  notes-editor:
    recipe: t3-project
    with: {directory: "${documents}/notes"}
```

The Hub places every use as ordinary declarations before it plans. In this
example they are all script steps. Each step
is named by its uses and its step, joined with dots: `api.source.clone`,
`api.env.sync`, `api.editor.register`, `cli.source.clone`,
`cli.tools.toolchain` and `notes-editor.register`. Each has its own plan line,
check, drift report and [change-log entry](activity.md), like a step in
`scripts.yaml`.

### Declare a recipe

A recipe holds these fields:

- `inputs` lists the names of the values each use supplies.
- `steps` maps step names to script steps. A step takes every field a step in
  `scripts.yaml` takes. In an environment input, `${name}` inserts one of the
  recipe's inputs, and `$${` writes a literal `${`. A recipe's text cannot name
  a fleet variable. Pass the variable's value through an input instead.
  `{step: <name>, output: <output>}` takes an output from another step of the
  same recipe. `{ref: <use>.<name>}` takes a value that one of the recipe's own
  uses exposes.
- `packages` maps recipe-local names to packages. A package takes the fields
  an item in [`packages.yaml`](packages.md) takes: `manager`, `name`,
  `version`, `state`, `options`, `autoUpdate` and `changesNetwork`. In `name`
  and `version`, `${name}` inserts one of the recipe's inputs. Manager-wide
  settings and `setup` stay in `packages.yaml`.
- `use` maps names to uses of other recipes, which the recipe contains.
- `expose` maps names to the values the recipe offers the uses that place it.
  An exposed value is either `{value: <text>, requires: [<name>, ...]}`, with
  text that names the recipe's inputs and the declarations of the recipe that
  must succeed before the value holds, or `<use>.<name>`, a value that one of
  its own uses exposes. `requires` names a step, a package or a key by its
  name, and a file or link by its destination exactly as the recipe writes it,
  such as `"${directory}/app.toml"`.
- `files` maps destinations to files, links and removals, as
  [`files.yaml`](files-and-links.md) does. A file gives its text in `content`
  and can set a `mode`. A link gives `link`, and a removal gives
  `state: absent`. `content` is the only source of a recipe file's text:
  nothing under `files/` supplies it. The `template` flag has no meaning in a
  recipe.
- `keys` maps names to shared settings, with the `path`, `format`, `key`,
  `hold` and `value` fields of [`keys.yaml`](#manage-a-shared-setting).
- `jobs` maps job names to scheduled jobs, with every field of a job in
  [`jobs.yaml`](scheduled-jobs.md): `command`, `args`, `log`, `schedule`,
  `account`, `availability` and `catchUp`. The key is the job's name on the
  Node.

In a destination, a link target, `content`, a key's `path`, each string in a
key's `value`, a job's key, `command`, each item of `args` and `log`,
`${name}` inserts one of the recipe's inputs and `$${` writes a literal `${`,
as in a step's environment input. A job's `schedule`, `account`,
`availability` and `catchUp` are literal. A recipe declares at least one of
its steps, uses, files, keys, packages or jobs. The packages, steps, keys,
uses and additions of one recipe cannot share a name. A job's key is not one
of those names, so it can equal a step's name.

### Use a recipe

A use names a `recipe`, gives each of its inputs a value in `with`, and can
add other recipes to this one use in `compose`. A value is text or a
reference:

- Text in a use under `use` at the top of the file can name fleet variables.
  Text in a use inside a recipe names that recipe's inputs.
- In `compose`, an addition can reference only the values the enclosing use
  exposes. Write `{ref: <name>}`. In the example, `env` and `editor` take
  `source` from `api`. Neither can reference the other.
- Outside `compose`, `{ref: <use>.<name>}` names a value that another use at
  the same level exposes.

A reference passes a value the Hub knows when it plans, and the work that
must succeed before that value holds. Here that work is steps. It can also be
packages, files, links and keys, as later sections show. A reference passes
no ownership. Only the step that declares a target manages it. Here `api.env.sync` and
`api.editor.register` each wait for `api.source.clone`, and neither waits for
the other. If the plan runs either consumer, it checks the clone first in the
same run. If the clone fails, both consumers are skipped. If the environment
fails, the editor still runs. The notes folder is plain text, so
`notes-editor.register` waits for nothing, and nothing in the recipe can create
or remove that folder.

A step's output is discovered when it runs. A step can still pass an output
to another step with `{step, output}`, but a use takes only text or a
reference, so an output can never choose a use's target or add work to the
plan.

### Place files and settings in a checkout

A file, link or setting waits for the steps that its text references. When
its text names an input that the use bound with `{ref: …}`, it waits for the
steps that reference requires. This recipe writes a configuration file and an editor setting inside a
checkout, and links a stable path to the checkout. The checkout path is
relative to the home folder, where steps run, and the recipe exposes it in the
`~/` form that a destination needs:

```yaml
# layers/base/recipes.yaml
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
```

```yaml
# layers/tag-dev/recipes.yaml
use:
  site:
    recipe: home-checkout
    with: {path: projects/site, remote: "https://example.com/org/site.git"}
    compose:
      config: {recipe: app-config, with: {directory: {ref: directory}, name: site}}
```

The use places the step `site.clone`, the files `~/projects/site/app.toml`
and `~/.config/app/current`, and the setting `site.config.editor`. A file or
link keeps its destination as its name, and a setting is named like a step.
All three wait for `site.clone`, because their text names `directory`. A
declaration whose text names no reference waits for nothing and keeps the
usual order of a run. Declaring `app-config` under the `use` of another recipe
places the same targets with the same prerequisites.

One apply clones the checkout, then writes the file, the link and the setting,
and verifies each. When the clone itself supplies `app.toml`, the write backs
up the cloned file and replaces it. A removal that the recipe declares in the
checkout takes a file the clone supplies in the same apply, and backs it up.
When the checkout already exists and its
check passes, the plan writes what differs and runs no clone. If the clone
fails, the run skips each declaration that waits for it and names the failed
step. If the clone is held, for example for sudo, the plan holds each
declaration that waits for it and names the held step.

A recipe file composes with `files.yaml`, `files/` and `keys.yaml` under their
rules. Two sources cannot declare one destination, nothing goes beneath a
declared link, and a recipe setting in a file that another writer edits keeps
that writer's entries with `hold: contain`. The Hub fixes every destination
before anything runs, so a step output can never choose one.

### Wait for a package

A recipe can declare the package that its steps need. A step waits for a
package when its environment input takes a value that a reference exposes,
and the exposed value `requires` the package. This recipe installs a Node.js
runtime through mise, and a service step waits for it:

```yaml
# layers/base/recipes.yaml
recipes:
  node-runtime:
    inputs: [version]
    packages:
      node: {manager: mise, name: node, version: "${version}"}
    expose:
      runtime: {value: "${version}", requires: [node]}
  web-service:
    inputs: [runtime]
    steps:
      start:
        inputs: {RUNTIME: "${runtime}"}
        check: |
          export XDG_RUNTIME_DIR="/run/user/$UID"
          state=$(systemctl --user show web.service --property=ActiveState --value) || exit 3
          test "$state" = active || exit 1
        apply: |
          export XDG_RUNTIME_DIR="/run/user/$UID"
          systemctl --user restart web.service
```

```yaml
# layers/tag-web/recipes.yaml
use:
  runtime: {recipe: node-runtime, with: {version: "24.11.1"}}
  web: {recipe: web-service, with: {runtime: {ref: runtime.runtime}}}
```

A step's Bash does not get the variables of a login session, so it sets
`XDG_RUNTIME_DIR` for `systemctl --user` itself. `systemctl is-active` is no
suitable check: it exits 3 for a stopped service, which fails the step instead of
starting the service.

The use places the package `mise:node`, the same item that
`items: [{manager: mise, name: node, version: "24.11.1"}]` in `packages.yaml`
declares, and the step `web.start`. On a Node without the runtime, one plan
and one apply run the mise setup step, install Node.js, and then run
`web.start`. The package keeps its manager, kind and name on the Node. Its
inventory, version bounds, release-age rule, sudo and network authorization
and `autoUpdate` policy are the ones a package in `packages.yaml` has.
Declaring `node-runtime` as a use of `web-service`, or adding it to a use
through `compose`, places the same package with the same prerequisites.

The step waits for what the package itself waits for, such as the mise setup
step. A package the plan finds installed within its bounds is settled, so the
plan has no package operation and the step runs normally. If the plan cannot
judge the package, because its inventory or capture is missing, or holds it,
for example for sudo, an attended network change or another account's
installation, the plan holds the step and names the package. If the install
fails, the run skips the step and names the package that failed.

Only a reference makes a step wait. A step that takes no such value keeps the
usual order of a run, which puts script steps before packages, even when the
same recipe declares the package. The same holds for a recipe file, link or
setting: it waits for a package when its text names an input that a use bound
with `{ref: …}` and the reference requires the package. A package's own text
cannot name such an input.

Two uses, or a use and `packages.yaml`, can declare one package. When the
declarations are identical the package is placed once, and the plan names every
place that declares it. When they differ, planning fails and names both
sources. An exposed value cannot require a package with `state: absent`.

### Schedule a job from a recipe

A recipe can schedule the command it installs. A job waits for what its text
references. When its key, `command`, an item of `args` or `log` names an input
that the use bound with `{ref: …}`, the job waits for what that reference
requires. This recipe writes a report script and installs jq, which the
script needs. A second recipe schedules the script every night:

```yaml
# layers/base/recipes.yaml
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
```

```yaml
# layers/tag-reports/recipes.yaml
use:
  reports:
    recipe: report-tool
    with: {home: /home/user}
    compose:
      nightly: {recipe: nightly-report, with: {command: {ref: command}, project: api}}
```

The use places the package `apt:jq`, the file `~/bin/report` and the job
`report-api`. The job waits for the file and the package, because its
`command` names `command`. On a Node with none of them, one apply writes
the script, installs jq, then installs the schedule. Declaring
`nightly-report` under the `use` of another recipe places the same job with
the same prerequisites.

The job's key, after substitution, is its name on the Node. The name does not
come from the uses, so regrouping recipes keeps the job and its history. Two
uses that produce one job name, or a use and a `jobs.yaml` job with that
name, fail the plan, and the message names both. After substitution every
field follows its rule in [`jobs.yaml`](scheduled-jobs.md). For example,
`command` must be an absolute path, and Handspike does not expand `~/` in it.
The plan shows the command and its arguments, as it does for a job in
`jobs.yaml`.

A recipe job keeps every other rule of a scheduled job. An operator applies
each schedule change. A job with `availability: unattended` or an `account`
needs the same sudo, and a job with an `account` needs the same
`--approve-jobs`. A job that the configuration names through a recipe is never
planned for removal.

### Know how each declaration is named and waits

A recipe can declare five kinds of target. Each kind joins what the matching
file of a scope declares, and its fields follow that file's rules. A name or
destination that a recipe and that file both declare fails the plan. Packages
are the exception: identical declarations of one package agree.

| Declaration | Name on the Node | How `requires` names it |
| --- | --- | --- |
| `steps` | Its uses and its name, such as `site.clone` | By its name |
| `packages` | Its manager and name, such as `apt:jq` | By its recipe-local name |
| `files`, with links and removals | Its destination, such as `~/bin/report` | By its destination as the recipe writes it. A removal cannot be required. |
| `keys` | Its uses and its name, such as `site.config.editor` | By its name |
| `jobs` | Its key after substitution, such as `report-api` | It cannot be required. |

A declaration waits through a reference. When its text names an input bound
with `{ref: …}`, it waits for every step, package, file, link and key that
the reference requires. A
package's own text cannot name such an input. A step also waits for each step
whose output it takes with `{step, output}`. A declaration that names no
reference and takes no output waits for nothing and keeps the usual order of
a run.

A prerequisite that the plan finds settled needs no change, and what waits for
it plans normally. A matching file or link can still show `monitor`, which only
[starts its drift check](files-and-links.md#files-that-already-match) and which
nothing waits for. One case differs: when a step waits for a settled
step, the run checks that step again first. A file, link, key or job that
waits for a settled step adds no such check. A file that already matches and a package installed
within its bounds are settled. A held prerequisite holds what waits for it,
and the plan names it. A file or link that the plan cannot write, such as a
destination where a folder stands, holds what waits for it, with the reason.
When a prerequisite fails, the run skips what waits for it and names the
failed operation.

### Name a combination

When a combination becomes common, move it into a recipe. This replaces the
`api` use above and plans the same steps, inputs and requirements:

```yaml
# layers/base/recipes.yaml
recipes:
  python-workstation-project:
    inputs: [path, remote]
    use:
      project:
        recipe: development-project
        with: {path: "${path}", remote: "${remote}"}
        compose:
          env: {recipe: uv-environment, with: {directory: {ref: source}}}
          editor: {recipe: t3-project, with: {directory: {ref: source}}}
    expose: {source: project.source}
```

```yaml
# layers/tag-dev/recipes.yaml
use:
  api:
    recipe: python-workstation-project
    with: {path: "${projects}/api", remote: "https://example.com/org/api.git"}
```

The new grouping renames the steps, such as `api.project.source.clone`, so
plans stay readable. When a plan stops declaring a step name and declares a new
one for an otherwise identical step, it shows a move instead of a removal and
an install:

```text
  move scripts api.project.source.clone: move the kept check of api.source.clone to api.project.source.clone
```

An identical step has the same check, `apply` and `down`, the same inputs after
substitution, the same account and timeouts, and outputs from the same producers
under their new names. On a move, the Agent keeps the step's check under the new
name, with its last drift result and when it was first seen, and the Hub
renames its drift record. Nothing runs on the Node, and its next drift report
names the step by its new name. A move needs no operator, so a Node that was
away when you edited the recipe also gets the move. Files, links, keys, packages and
jobs are named by their targets, not by their uses, so a regrouping leaves them
as they were.

A changed step is not moved. For example, a new path or remote changes the step's
inputs. The plan then stops monitoring the old name, which removes nothing, and
checks the new name before it runs `apply`. The plan also uses that pair for a step it
cannot match exactly once: two identical steps renamed together, a check
that was never recorded, or a consumer whose producer moved in an earlier run
that stopped before the consumer's own move. An Agent from before moves gets the same pair. It
reports no `scripts.move` formula, and the plan checks only what the Agent
holds. A settled Node's checks pass, so nothing runs again either way, but the
step's drift history starts again under its new name.

### Compose recipes across scopes

Each named recipe composes as one unit, like a script step: a narrower scope
replaces it, and two tags that declare it differently need a Node override.
Each use composes the same way by name, with its `with` and `compose` as one
unit. The order of a Node's tags never changes the result. Two tags that
declare a use or a recipe identically agree, and the plan names both as its
origin. Write `null` to withdraw a use. As with
any withdrawn step, its resources stay in place, and the next plan stops
monitoring its steps. For example, withdraw the `dev` tag's `notes-editor`
use on just `node-a`.

```yaml
# layers/host-node-a/recipes.yaml
use:
  notes-editor: null
```

To add a recipe to a use on one Node, restate the whole use at that Node's
scope. Here `node-a` also registers the CLI with the editor. Other Nodes with
the `dev` tag keep the `cli` use from `layers/tag-dev/recipes.yaml` and get no
`cli.editor.register` step:

```yaml
# layers/host-node-a/recipes.yaml
use:
  cli:
    recipe: development-project
    with: {path: "${projects}/cli", remote: "https://example.com/org/cli.git"}
    compose:
      tools: {recipe: rustup-toolchain, with: {directory: {ref: source}}}
      editor: {recipe: t3-project, with: {directory: {ref: source}}}
```

If `layers/tag-dev/` and `layers/tag-editor/` both declare `use.api` and the
declarations differ, the plan for a Node with both tags fails. The message
names both scopes:

```text
recipes.use.api is invalid: conflicting declarations in tag-dev, tag-editor. Set this value at Node scope to resolve the conflict. Fix the file and run handspike again.
```

Declare `api` in `layers/host-<node>/recipes.yaml` to settle it for that Node.
The Node's declaration replaces both, and the plan names `host-<node>` as the
origin of its steps.

### Remove what a use placed

Withdrawing a use with `null`, or deleting an addition from its `compose`,
stops monitoring its steps and leaves their resources in place. To remove
them, set `state: absent` on the use, or on one addition. Every step that the
use places, through its recipe, its nested uses and its additions, becomes an
absent step, so each needs a `down`. A step the recipe declares with
`state: absent` is absent in every use of that recipe. Planning checks each
recipe on its own first, so it refuses a recipe whose absent step still has a
present consumer in that recipe, even when the whole use is absent. Take
`state: absent` off that step and keep it on the use. Only a use under the
Fleet's own `use`, and its additions, take `state`: a use inside a recipe's
definition is part of that recipe, and planning refuses a `state` there.

The recipes above declare no `down`, so give each step a removal reaches one
first. For `t3-project`, `down: 't3 project remove "$DIR"'` removes the
registration, and T3 Code refuses a project that still has threads. For
`git-checkout`, use a down that refuses a checkout with local work, such as the
one in the `handspike-recipes` skill's workspace example.

An addition removes only what it places. Here `node-a` removes the editor
registration and keeps the checkout and the environment that the registration
waited for:

```yaml
# layers/host-node-a/recipes.yaml
use:
  api:
    recipe: development-project
    with: {path: "${projects}/api", remote: "https://example.com/org/api.git"}
    compose:
      env: {recipe: uv-environment, with: {directory: {ref: source}}}
      editor: {recipe: t3-project, with: {directory: {ref: source}}, state: absent}
```

A reference passes no ownership, so it never removes the target it names.
Planning refuses the removal of a step while a present declaration still waits
for it. In this fleet the `dev` tag places a checkout and an environment that
references it, and `node-a` declares only the checkout absent:

```yaml
# layers/tag-dev/recipes.yaml
use:
  site: {recipe: git-checkout, with: {path: "${projects}/site", remote: "https://example.com/org/site.git"}}
  site-env: {recipe: uv-environment, with: {directory: {ref: site.directory}}}
```

```yaml
# layers/host-node-a/recipes.yaml
use:
  site:
    recipe: git-checkout
    with: {path: "${projects}/site", remote: "https://example.com/org/site.git"}
    state: absent
```

The message names both declarations, the uses that placed them and the
scopes of those uses:

```text
recipes.yaml is invalid: step site-env.sync, placed by use.site-env in tag-dev at recipes.uv-environment.steps.sync, waits for step site.clone, placed by use.site in host-node-a at recipes.git-checkout.steps.clone, which is absent. A target is removed only when nothing present still requires it: declare site-env.sync absent too, so it is removed first, or keep site.clone present. Fix the file and run handspike again.
```

Declare the consumers absent too, or withdraw them. A file, link, setting or
job that waits for the step must be withdrawn: a use cannot declare it
absent. When the consumers and the step they wait for are all absent, the
plan removes the consumers first. It reads the step's outputs with its check,
runs each consumer's down, and runs the step's own down only after every
consumer's down succeeded. If one fails, the step and what it manages stay,
and the next apply tries again. The step's own down still makes its native
checks, such as refusing a checkout that holds local work.

An absent use places only steps. Its recipe and the recipes it uses must
declare no files, links, settings, packages or jobs. Withdraw such a use
instead. Withdrawal removes its jobs on the next operator apply, and each
setting value the Agent added and can still verify. Its files, links, packages
and what its steps made stay in place. To remove a file, link or package too,
declare it with `state: absent` in `files.yaml` or `packages.yaml`. An
addition inside an absent use cannot declare `state: present`.

### Know what planning refuses

Planning fails and names the place in `recipes.yaml` when:

- a name of a recipe, use, addition, step, package, key, input or exposed
  value uses a
  character other than ASCII letters, digits, `-` and `_`,
- a field is not one this section lists,
- a use names an unknown recipe, leaves out one of its inputs, or supplies an
  input the recipe does not declare,
- a value in `with` is neither text nor a reference,
- a reference names an unknown use or a value that the use does not expose,
- uses reference each other in a cycle, or a recipe uses itself, directly or
  through other recipes,
- a recipe's text names an input the recipe does not declare,
- an exposed value requires a step, package, key, file or link the recipe
  does not have, or a package, file or link with `state: absent`,
- a use sets `state` to something other than `present` or `absent`, an absent
  use places a step with no `down` or a file, link, key, package or job, or an
  addition inside an absent use declares `state: present`,
- a present step, file, link, key or job waits for an absent step. The message
  names both, with the uses and scopes that placed them,
- an absent step has the same check, account and inputs as a present step, from
  any file. The message names both, with their files and scopes,
- a package has a field or a value that `packages.yaml` refuses, such as an
  unknown field or `autoUpdate` without a version range. The message names
  the package in `recipes.yaml`,
- a package's text names an input bound to a reference that waits for
  anything: a step, package, file, link or key,
- two places declare one package differently, whether two uses or a use and
  `packages.yaml`. The message names both,
- steps take outputs from each other in a cycle,
- an addition, a use, a package, a key and a step of one recipe share a name,
- a placed step's full name is also a step in `scripts.yaml` or a step that
  `repeats.yaml` places,
- a recipe file has no `content`, sets `template`, or combines a link, a
  removal and content,
- a placed destination or key path is not under `~/`, or a placed
  destination, link target or key path holds a `..` part. The message names
  the use and the declaration in `recipes.yaml`,
- two uses, or a use and a scope's `files.yaml` or `files/`, declare one
  destination after normalization. The message names both,
- a placed file, link, removal or key is beneath a declared link, a placed key
  is in a file managed whole, or it overlaps another key or uses another
  format in the same file,
- a placed key's full name is also a key in `keys.yaml`,
- a placed job's name breaks the job name rule after substitution, its
  `command` is not an absolute path, or it has a field or value that
  `jobs.yaml` refuses. The message names the use and the job in
  `recipes.yaml`,
- two uses, or a use and a scope's `jobs.yaml`, declare one job name. The
  message names both,
- a Node declares packages, in `packages.yaml` or a recipe, and a placed step
  uses a package setup name (`packages.homebrew`, `packages.xcode` or
  `packages.mise`).

The Hub checks every named recipe, used or not, with empty inputs.

### See where a step comes from

The plan shows the origin of each operation that a recipe places: each step,
package, file, link, setting and job. Under the
operation, `placed by` lists each use that placed the step, outermost first.
For each use it gives the scopes that declared it and the recipe it names,
with the scopes that recipe came from. The line ends with the recipe declaration, such as a step or
`recipes.app-config.files.${directory}/app.toml`.
When several uses, or a use and `packages.yaml`, declare one package
identically, `also placed by` and `also declared in packages.yaml` lines name
the others. Each `waits for` line names a step, package, file, link or key
that must succeed first. For a step
output it identifies the input that consumes it. For a recipe reference
it shows the chain of references, producer first. When both steps are
absent, the consumer waits for the read of the producer's outputs. The
producer's own removal waits for the consumers to finish their downs.

```text
  check api.editor.register and run apply if needed (user, check as user)
    placed by use.api in tag-dev (recipe development-project from base) › use.api.compose.editor in tag-dev (recipe t3-project from base), at recipes.t3-project.steps.register
    waits for api.source.clone through recipes.git-checkout.expose.directory › recipes.development-project.expose.source › use.api.compose.editor.with.directory
```

`handspike plan` and `handspike-hub node plan` print these lines. Their JSON
gives the same facts as the `trace` of each operation in `run` and `held`.
The `at` field names a declaration in `recipes.yaml`. Each `requires` entry
names the prerequisite step and the input or references that explain it.
A standalone consumer's input is identified by its location in `scripts.yaml`.
A package that a step waits for appears as `waits for package mise:node`, and
as a requirement with `kind: package` in the JSON. A file, link or key appears
the same way, as `waits for file ~/bin/report`, `waits for link …` or
`waits for key site.config.editor`, with `kind` set to `file`, `link` or
`key`. A key is named as the Hub places it. A trace never shows a check or
an output. It shows no input value either, except inside a name the plan
already shows: a file or link requirement gives the resolved destination, so
an input that the destination names appears there. The plan digest leaves the trace out, like
the descriptions. Moving a use to another scope without changing its steps
keeps the digest, because the push is the same.
