# Managing packages

The Hub plans package changes from the Fleet configuration and the paired
Agent's observations. The Agent runs the package manager on its Node. Normal
package work needs no SSH route from the Hub.
See [the Mac pilot](mac-pilot.md) to apply packages and dotfiles together.

The package lane has two adapters. Homebrew manages formulae, casks and taps
on macOS. [mise](https://mise.jdx.dev) manages global tools on macOS and
Linux.

## Declare packages

Put `packages.yaml` in a [scope](fleet-configuration.md#select-scopes-with-tags).
Each item names its `manager`. One file can declare items for both managers.

```yaml
items:
  - manager: brew
    name: hello
  - manager: brew
    name: firefox
    version: latest
    options: {kind: cask, greedy: true}
  - manager: mise
    name: node
    version: "22"
  - manager: mise
    name: npm:prettier
    version: latest
  - manager: mise
    name: ripgrep
    state: absent
```

Each manager validates the names, versions and options it supports. Use the
manager, kind and name together to identify an item. A narrower scope replaces
the declaration as a unit. Resolve conflicting tags at Node scope. Reject
duplicate declarations in one scope.

| Declaration | What apply does |
| --- | --- |
| Omit the version | Ensure the item is installed. Leave an installed version alone. |
| `version: latest` | Install if missing, otherwise upgrade when the manager reports an update. |
| A mise pin, such as `"22"` | Install a version that meets the pin if none is installed. Never upgrade. |
| `state: absent` | Uninstall the item. For mise, keep versions that another folder's mise configuration still needs. |
| Withdraw the declaration | Retire the check on apply. Change nothing on the Node. |

An absence declaration needs neither an install nor an upgrade to satisfy it.
Only `latest` follows new releases. A Node does not yet move within a version
range on its own.

### Homebrew items

Homebrew uses the exact formula or cask name, including any version or
channel in the name, such as `python@3.13`. The default kind is `formula`.
Set `options: {kind: cask}` for a cask. A tap uses its `owner/repository` name
and `options: {kind: tap}`. `state: absent` uninstalls a formula or cask, or
untaps a tap.

Homebrew accepts only an omitted version or `latest`. Any other version is a
configuration error. A tap has no version. Only a cask can request
`greedy: true`. Use that choice for both the outdated check and the upgrade
of that cask. It never requests an upgrade by itself. Homebrew items require
a macOS Node.

### mise items

A mise item names a tool as `mise ls` lists it, with its backend prefix when
it has one: `node`, `npm:prettier`, `aqua:cli/cli` or `github:owner/repo`.
A mise item has no kind and no options. Two spellings are configuration
errors, because mise lists the tool under another name and Handspike could
never match the declaration to what is installed: a `core:` prefix, since mise
lists `core:node` as `node`, and tool options in brackets, since mise lists
`cargo:ripgrep[features=pcre2]` as `cargo:ripgrep`. A registry alias, such as
`nodejs` for `node` or `golang` for `go`, fails its apply for the same reason:
mise writes the tool under its own name. Handspike removes that entry from
`handspike.toml` again, keeps what was installed, and names the tool to
declare instead.

A version is omitted, `latest`, or a pin that mise reads, such as `"22"`,
`"22.4.1"`, `temurin-21` or `prefix:1.2`. Handspike passes the pin to mise as
written, version prefixes such as `prefix:` included. A pin is met when mise
resolves it to an installed version.

Handspike writes each declared tool into its own global mise file,
`~/.config/mise/conf.d/handspike.toml`, through `mise use`. It never edits
`~/.config/mise/config.toml` or another file. An omitted version and `latest`
both write `latest`. A pin writes the pin. A tool that is already installed
when an omitted version takes it under management keeps its installed version.

These global mise files outrank `handspike.toml`: `config.override.toml`,
`config.local.toml`, `mise.toml` and `config.toml` in `~/.config/mise`, and a
file in `conf.d` whose name sorts after `handspike.toml`. A tool that one of
them asks for overrides the declaration.
Handspike then holds the item and names the file to change. It holds
`state: absent` the same way while a global mise file other than its own asks
for the tool.

`state: absent` removes the tool from `handspike.toml` with `mise unuse`, then
prunes the versions of the tool that no configuration mise tracks still
needs. It is met when no global mise file asks for the tool and mise would
prune no version of it. A version that another folder's `mise.toml` still
needs stays installed and appears as undeclared.

A withdrawn declaration leaves its entry in `handspike.toml` and the tool
installed. The tool then appears as undeclared. Declare `state: absent` to
remove it.

A shell sees `handspike.toml` only while mise reads its default global files.
Setting `MISE_GLOBAL_CONFIG_FILE` or `MISE_CONFIG_DIR` in a shell turns the
`conf.d` folder off or moves it, so that shell no longer sees the declared
tools.

## Observe and verify

Each adapter lists installed items with their versions, reports what's
outdated, and knows how to install, upgrade and remove an item. The lane
compares those answers with declarations and records the outcomes of
Handspike's operations. It keeps these questions separate.

- **Is it declared?** Every installed item outside the effective declarations
  is undeclared, including dependencies.
- **Why was it installed?** Report a direct request, a dependency or an
  unknown reason, according to the manager's evidence.
- **Did Handspike install it?** Taking an existing installation under
  management is distinct from installing it.
- **Is an update available?** Report it even when the declaration allows
  the installed version. A newer release alone is not drift.

None of those observations authorizes removal. Use the installed list for
coverage. A failed listing cannot establish that nothing is installed. A
failed capture refuses planning. Keep tap URLs and raw installer output out of
reports.

Homebrew can omit installed formulae from its metadata response, so its
installed list comes from `brew list`. mise lists every installed version of
every tool, including tools that only another folder's `mise.toml` uses. A
tool is a direct request when a global mise file asks for it, and the reason is
unknown otherwise. Handspike asks mise for updates only to tools that a global
mise file asks for, so another installed tool shows no update status. The
update check runs online. mise's offline check reports nothing outdated, so
Handspike never reads a failed or offline check as current.

Package observations are a capture source in the Agent’s state-shift log.
The separate [machine inventory](machine-inspection.md) supplies setup facts.

Report each manager's packages by default wherever it is present, even before
the first declaration and after the last one is withdrawn. The fleet can opt
out of reporting undeclared items. An opt-out cannot turn an unobserved package
into a missing one.

The Hub plans operations and tracks which Nodes still owe work. The Agent
probes before changing anything and verifies the result afterward. It checks
the recorded local state for drift without looking up newer releases. On a
second plan with the same declarations and settled observations, no operation
is needed.

A mise item drifts when its entry leaves `handspike.toml`, another file
overrides it, or no installed version meets its pin. Moving to another
installed version that still meets the pin is not drift.

Handspike runs mise from the root folder, with mise's default folders for the
managed account and without running a configuration's `[env]` scripts. Every
read runs offline except the update check. It sees the global mise files and
the `conf.d` folder. A `mise.toml` in the home folder or in any other folder
applies in that folder and the folders below it. Handspike neither reads nor
reports one as an override.

## Prepare a package manager

A declaration that needs a package manager selects that manager's default
setup recipe. An unknown prerequisite holds dependent work. Each installer
checks again on the Node. The package manager runs as the managed account.

The fleet can replace a default Bash step under `setup` in `packages.yaml`.
The keys are `xcode`, `homebrew` and `mise`. Each replacement supplies a
complete `check` and `apply` pair with the script step's account and timeout
options. Leave the step names `packages.xcode`, `packages.homebrew` and
`packages.mise` free in `scripts.yaml` when using `packages.yaml`.
Keep updates to the tools in the setup recipe. A fleet can check a required
tool version and supply its update command without changing package policy.

Never install a second copy of a package manager to work around a problem
with the first. Distinguish installation, visibility and write access.

### Homebrew

On a Mac without Homebrew, the Hub checks the paired Agent's current
inspection for Git and the Xcode Command Line Tools. It plans missing
developer tools before Homebrew and Homebrew before packages. Use the
[one-run sudo approval](fleet-configuration.md#authorize-one-apply) for setup
that requires it.

Use an existing Homebrew installation in place, including one outside the
Agent's PATH. When another account owns Homebrew, warn and leave ownership and
permissions alone. If the managed account cannot write, hold package changes
and tell the operator to grant write access or change ownership. Supplying
sudo for a run does not release that hold. Once the account can write, the
owner need not change.

### mise

Handspike looks for mise at `~/.local/bin/mise`, then in Homebrew's `bin`
folders, `/usr/local/bin` and `/usr/bin`, and uses the first it finds in place.
It never runs a `mise` found only on PATH. When the Agent's package capture
finds no mise there, the Hub checks the paired Agent's current
[inventory](machine-inspection.md) for a `mise` program anywhere else. When the
inventory lists one, the Hub holds the setup step and the mise items and names
that path, so Handspike never installs a second copy. Move mise to a known
folder, or replace the setup step. When the inventory lists none, the Hub plans
the mise setup step before mise items. A missing or unknown inventory holds the
setup step and the items.

The default step runs the official installer of a mise release that Handspike
pins with its SHA-256, and the installer checks the release archive against
the checksums built into it. It installs to `~/.local/bin/mise` and needs no
sudo. It needs `curl`, `tar` and a SHA-256 tool on the Node. The step does not
change the shell's PATH or activate mise in a shell; a dotfile recipe does
that.

If the managed account cannot write mise's data folder,
`~/.local/share/mise`, its state folder, `~/.local/state/mise`, or its
configuration folders, `~/.config/mise` and `~/.config/mise/conf.d`, hold
mise changes and tell the operator to grant write access.

## Read package state

The Hub reports the latest package observations for the Node, including
installed versions, outdated items, declaration status, install reason and
evidence of installation by Handspike. Set `inventory: false` in
`packages.yaml` to omit undeclared items from background reports for every
manager. The Agent still observes the items needed to manage declarations and
retire checks. The Hub sends the selection and per-cask choices in the capture
scope. A missing or stale selection cannot establish absence. Keep existing
reports readable when a peer has no package support, or no mise support.
Leave package work pending until the Agent can report and carry out the
requested operations.
