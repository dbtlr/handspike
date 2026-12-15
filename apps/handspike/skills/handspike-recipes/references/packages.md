# Packages

Read this when you install, keep current or remove software through a package manager. The packages lane has one adapter today: Homebrew, on macOS Nodes. A Node with another `os` that receives a package declaration fails its plan, so keep packages in `layers/os-darwin/` or in a scope that only Macs reach.

## Declare packages

`packages.yaml` holds an `items` list.

`layers/os-darwin/packages.yaml`:
```yaml
items:
  - {manager: brew, name: hello}
  - {manager: brew, name: python@3.13, version: latest}
  - {manager: brew, name: firefox, version: latest, options: {kind: cask, greedy: true}}
  - {manager: brew, name: example/tools, options: {kind: tap}}
  - {manager: brew, name: tree, state: absent}
```

| Field | Meaning |
| --- | --- |
| `manager` | `brew`. |
| `name` | The exact formula or cask name, including any version in it, such as `python@3.13`. A tap is `owner/repository`. |
| `version` | Leave it out to install the item once and leave its version alone. `latest` also upgrades whenever Homebrew reports an update. No other version is accepted, and neither a tap nor an item with `state: absent` takes one. |
| `state` | `present`, the default, or `absent`, which uninstalls a formula or cask, or untaps a tap. |
| `options.kind` | `formula`, the default, `cask` or `tap`. |
| `options.greedy` | For a cask only: `true` makes Homebrew's outdated check and upgrade include casks that update themselves. It never upgrades by itself. |

The manager, kind and name identify an item. A narrower scope that declares the same item replaces it whole. One scope cannot declare an item twice. Tags that disagree about an item need a Node override.

Withdrawing an item stops handspike checking it and leaves it installed. Use `state: absent` to remove it.

## Wait for the selection

The Agent reports packages against the selection the Hub last gave it. After you add, remove or change an item, the next plan can hold every package item until the Agent checks in again with a report for the new selection. File changes in the same plan are not held. Plan again after a check-in, and apply once nothing is held.

## Read what is installed

`handspike state` lists each item with its installed version, whether an update is available, whether it is declared, why it was installed and whether handspike installed it. An available update is not drift. Only an item declared `latest` acts on it. Undeclared items are reported but never removed. Add `inventory: false` to a `packages.yaml` to leave undeclared items out of reports.

## Prepare Homebrew

When a Mac has no Homebrew, the plan installs the developer tools, then Homebrew, then the packages, using the inventory facts `xcode-tools`, `git` and `homebrew`. The plan holds package work while a fact is unknown. Both default installers call sudo, so a person must authorize that apply.

When Homebrew is present but the managed account cannot write to it, the plan holds package work and asks the operator to fix ownership or grant write access. Sudo does not release that hold, and handspike never installs a second Homebrew. Preparing the account and its Homebrew is the operator's job, not a recipe's.

To replace how a fleet installs the developer tools or Homebrew, give a complete `check` and `apply` under `setup.xcode` or `setup.homebrew`. Each takes the script step's `elevation`, `checkAs` and timeout fields. Leave the step names `packages.xcode` and `packages.homebrew` unused in `scripts.yaml`.
