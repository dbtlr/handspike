# Packages

Read this when you install, keep current or remove software through a package manager. The packages lane has two adapters. Homebrew manages formulae, casks and taps on macOS Nodes. mise manages global tools on macOS and Linux Nodes. A Node with another `os` that receives a Homebrew item fails its plan, so keep Homebrew items in `layers/os-darwin/` or in a scope that only Macs reach. A mise item can sit in any scope.

## Declare packages

`packages.yaml` holds an `items` list. Each item names its `manager`, and one file can hold both.

`layers/os-darwin/packages.yaml`:
```yaml
items:
  - {manager: brew, name: hello}
  - {manager: brew, name: python@3.13, version: latest}
  - {manager: brew, name: firefox, version: latest, options: {kind: cask, greedy: true}}
  - {manager: brew, name: example/tools, options: {kind: tap}}
  - {manager: brew, name: tree, state: absent}
```

`layers/base/packages.yaml`:
```yaml
items:
  - {manager: mise, name: node, version: "22"}
  - {manager: mise, name: npm:prettier, version: latest}
  - {manager: mise, name: ripgrep, state: absent}
```

| Field | Meaning |
| --- | --- |
| `manager` | `brew` or `mise`. |
| `name` | For Homebrew, the exact formula or cask name, including any version in it, such as `python@3.13`. A tap is `owner/repository`. For mise, the tool as `mise ls` lists it, with its backend prefix when it has one, such as `node`, `npm:prettier` or `aqua:cli/cli`. A mise name never starts with `core:`, never carries options in brackets, and is never a registry alias such as `nodejs` or `golang`: declare `node` or `go`. |
| `version` | Leave it out to install the item once and leave its version alone. `latest` also upgrades whenever the manager reports an update. Homebrew accepts no other version, and neither a tap nor an item with `state: absent` takes one. mise also takes a pin it reads, such as `"22"` or `"22.4.1"`: the item is met by any installed version that meets the pin, and never upgrades. Quote a pin, so YAML keeps it a string. |
| `state` | `present`, the default, or `absent`. For Homebrew it uninstalls a formula or cask, or untaps a tap. For mise it removes the tool from handspike's own mise file and its versions that no other mise configuration needs. |
| `options.kind` | Homebrew only: `formula`, the default, `cask` or `tap`. |
| `options.greedy` | Homebrew casks only: `true` makes Homebrew's outdated check and upgrade include casks that update themselves. It never upgrades by itself. |

The manager, kind and name identify an item. A narrower scope that declares the same item replaces it whole. One scope cannot declare an item twice. Tags that disagree about an item need a Node override.

Withdrawing an item stops handspike checking it and leaves it installed. Use `state: absent` to remove it.

handspike writes each mise tool into its own global mise file, `~/.config/mise/conf.d/handspike.toml`, and never edits another. When a global mise file that outranks it, such as `~/.config/mise/config.toml`, asks for the same tool, the plan holds the item and names that file. Remove the tool from that file.

## Wait for the selection

The Agent reports packages against the selection the Hub last gave it. After you add, remove or change an item, the next plan can hold every item of that manager until the Agent checks in again with a report for the new selection. File changes in the same plan are not held. Plan again after a check-in, and apply once nothing is held.

## Read what is installed

`handspike state` lists each item with its installed versions, whether an update is available, whether it is declared, why it was installed and whether handspike installed it. An available update is not drift. Only an item declared `latest` acts on it. Undeclared items are reported but never removed. mise reports every installed version of every tool, including tools only a project's `mise.toml` uses. Add `inventory: false` to a `packages.yaml` to leave undeclared items out of reports.

## Prepare Homebrew

When a Mac has no Homebrew, the plan installs the developer tools, then Homebrew, then the packages, using the inventory facts `xcode-tools`, `git` and `homebrew`. The plan holds package work while a fact is unknown. Both default installers call sudo, so a person must authorize that apply.

When Homebrew is present but the managed account cannot write to it, the plan holds package work and asks the operator to fix ownership or grant write access. Sudo does not release that hold, and handspike never installs a second Homebrew. Preparing the account and its Homebrew is the operator's job, not a recipe's.

## Prepare mise

handspike uses the first mise it finds in `~/.local/bin`, Homebrew's `bin` folders, `/usr/local/bin` or `/usr/bin`. With none there, the plan installs mise into `~/.local/bin` before the mise items. That step needs no sudo. It does not put mise on the shell's PATH or activate it in a shell; a file recipe for the shell profile does that.

The plan holds mise work instead when the Node's inventory lists a `mise` somewhere else, and names its path: handspike never installs a second copy. Move that mise to a known folder, or replace the setup step. It also holds mise work while the inventory is missing, and when the managed account cannot write mise's folders.

## Replace a setup step

To replace how a fleet installs the developer tools, Homebrew or mise, give a complete `check` and `apply` under `setup.xcode`, `setup.homebrew` or `setup.mise`. Each takes the script step's `elevation`, `checkAs` and timeout fields. Leave the step names `packages.xcode`, `packages.homebrew` and `packages.mise` unused in `scripts.yaml`.
