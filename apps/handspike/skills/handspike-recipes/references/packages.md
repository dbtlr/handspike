# Packages

Read this when you install, keep current or remove software through a package manager. The packages lane has three adapters. Homebrew manages formulae, casks and taps on macOS Nodes. mise manages global tools on macOS and Linux Nodes. apt manages Debian packages on Linux Nodes that have apt. A Node with another `os` that receives a Homebrew item fails its plan, so keep Homebrew items in `layers/os-darwin/` or in a scope that only Macs reach. A mise item can sit in any scope. A Mac that receives an apt item holds it as apt not present, so keep apt items in `layers/os-debian/`.

For a change to connectivity, use `changesNetwork: true` and follow
[the network approval and recovery steps](../SKILL.md#mark-changes-to-connectivity).

## Declare packages

These exact names always require an attended change and fresh connection
checks. Leave off `autoUpdate: true`. The rule includes apt architecture
qualifiers and official Homebrew names, even with `changesNetwork: false`.
Mark other affected items explicitly, including those from third-party taps.

| Manager and kind | Packages that require network checks |
| --- | --- |
| apt | `firewalld`, `iptables`, `iptables-persistent`, `netfilter-persistent`, `nftables`, `openconnect`, `openvpn`, `strongswan`, `tailscale`, `ufw`, `wireguard`, `wireguard-tools` |
| Homebrew formula | `openconnect`, `openvpn`, `strongswan`, `tailscale`, `wireguard-go`, `wireguard-tools` |
| Homebrew cask | `little-snitch`, `lulu`, `mullvad-vpn`, `tailscale`, `tailscale-app`, `tunnelblick` |

`packages.yaml` holds an `items` list. Each item names its `manager`, and one file can hold items of every manager.

A named recipe can declare packages too, so a step that takes a reference to one waits for its install in the same apply. See [Wait for a package in a recipe](recipes.md#wait-for-a-package-in-a-recipe).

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
mise:
  minimumReleaseAge: "7d"
items:
  - {manager: mise, name: node, version: "22", autoUpdate: true, options: {minimumReleaseAge: "0s"}}
  - {manager: mise, name: jq, version: ">=1.7 <1.8"}
  - {manager: mise, name: npm:prettier, version: latest}
  - {manager: mise, name: ripgrep, state: absent}
```

| Field | Meaning |
| --- | --- |
| `manager` | `brew`, `mise` or `apt`. |
| `name` | For Homebrew, the exact formula or cask name, including any version in it, such as `python@3.13`. A tap is `owner/repository`. For mise, the tool as `mise ls` lists it, with its backend prefix when it has one, such as `node`, `npm:prettier` or `aqua:cli/cli`. A mise name never starts with `core:`, never carries options in brackets, and is never a registry alias such as `nodejs` or `golang`: declare `node` or `go`. For apt, the Debian binary package as `dpkg-query` lists it, such as `curl`; a bare name means the Node's native architecture or an architecture-independent package, and `libc6:i386` names a foreign architecture. Name the real package, never a virtual one such as `mail-transport-agent`. |
| `version` | Omit to install once. Use `latest` to upgrade on apply. For Homebrew use a named channel such as `python@3.13` and no other version selector. Taps and absent items take no version. For apt and mise, quote an exact version or a comparison range. |
| `autoUpdate` | Set `true` only when asked for automatic upgrades of an installed item. Omit it or use `false` for apply only. |
| `options.minimumReleaseAge` | For mise tools, override the scoped `mise.minimumReleaseAge`. Use `"0s"` to waive only the delay. |
| `state` | `present`, the default, or `absent`. For Homebrew it uninstalls a formula or cask, or untaps a tap. For mise it removes the tool from handspike's own mise file and its versions that no other mise configuration needs. For apt it runs `apt-get remove`, keeping the package's configuration files and the dependencies apt installed with it. |
| `options.kind` | Homebrew only: `formula`, the default, `cask` or `tap`. |
| `options.greedy` | Homebrew casks only: `true` makes Homebrew's outdated check and upgrade include casks that update themselves. It never upgrades by itself. |

The manager, kind and name identify an item. A narrower scope that declares the same item replaces it whole. One scope cannot declare an item twice. Tags that disagree about an item need a Node override.

Use `"22"` to follow 22.x and `"22.4"` to follow 22.4.x on apply, including in existing mise declarations. Pin `"22.4.1"` to stay on one patch. For an explicit range combine comparisons with spaces, for example `">=18 <19"`. Every bound must hold. Use dotted numbers for mise and Debian versions for apt. A Debian pin such as `"1:2.0-2~deb13"` names the exact release. An apply never downgrades to reach a pin.

The example lets the Agent upgrade Node.js within 22.x even while disconnected from the Hub. Other mise releases wait seven days and require an apply. Omit both age settings to inherit mise’s rules. mise checks only known release dates and exempts exact pins. Handspike checks a range against the age-filtered releases before requesting an exact target.

Withdrawing an item stops handspike checking it and leaves it installed. Use `state: absent` to remove it.

handspike writes each mise tool into its own global mise file, `~/.config/mise/conf.d/handspike.toml`, and never edits another. When a global mise file that outranks it, such as `~/.config/mise/config.toml`, asks for the same tool, the plan holds the item and names that file. Remove the tool from that file.

`layers/os-debian/packages.yaml`:
```yaml
items:
  - {manager: apt, name: curl, version: ">=8 <9"}
  - {manager: apt, name: iperf3, state: absent}
apt:
  elevation: sudo
```

apt changes always run `apt-get` through sudo. `apt.elevation` chooses only when the Hub needs a person for them. `sudo`, the default, holds every apt install, upgrade and removal that the plan expects until an operator authorizes one apply, so hand that apply to the operator. Declaring a package that is already installed as declared changes nothing on the Node and needs no sudo. A package that changes the network still waits for a reviewed apply, and one that a rollout lists waits for its stage. On a Node with full passwordless sudo no apt change is held for sudo. `user` says that the Node's sudo rules let the managed account run apt-get without a password, such as `user ALL=(root) NOPASSWD:SETENV: /usr/bin/apt-get`, so apt changes go out with ordinary work; a change that asks for a password then holds for authorization. A narrower scope replaces `apt.elevation`, as it does `inventory`.

handspike never lets apt remove a package as a side effect. An install or upgrade that would remove another package fails. When removing a `state: absent` package would also remove packages that depend on it, the plan holds the item and names them: declare those absent too, or withdraw the absence. handspike never changes an `apt-mark hold`: an item whose package is held is held while it needs a change, until the operator runs `sudo apt-mark unhold`. When dpkg reports an interrupted run, every apt change holds until the operator runs `sudo dpkg --configure -a`. The same holds while dpkg lists any package on the Node, declared or not, as unfinished, such as `half-configured`. The plan names that package and the repair: `sudo dpkg --configure -a`, a reinstall of the listed version after a failed unpack, or `sudo apt-get remove <name>` after a failed removal.

## Delegate upgrades only when requested

Only `autoUpdate: true` on `latest` or a range grants permission after an operator applies the recipe. A short mise selector such as `"22"` qualifies. A pin or an explicit equality term such as `=22.4.1` cannot opt in. Inclusive bounds such as `>=18 <=18.9` can. The Agent never starts the installation of a missing item. A scheduled apt upgrade can still install a declared package as a dependency when that package's own permission allows the version. Default apt elevation still requires one-run approval, except on a Node with full passwordless sudo, where the Agent upgrades on schedule.

A scheduled apt upgrade is held when apt would also move another declared package out of its range, or one without `autoUpdate: true`. When two apt packages must advance together, give both a range or `latest` and `autoUpdate: true`. Undeclared dependencies may move: declare one with a range to limit it. An operator's install or upgrade enforces the ranges and pins, not the opt-ins. A removal checks neither. A declared package that waits for a rollout stage moves with no other package, whatever its version, and a removal that would bring it in is refused too: run the procedure first. A removal that would bring in a declared package that changes the network is refused as well: apply that package first.

Set the interval on the Node in whole seconds. This example checks every six hours. Omit the field for daily checks.

`fleet/hosts/node-a.yaml`:
```yaml
name: node-a
os: debian
packageUpdateInterval: 21600
```

Review the complete permission list in `packages.updates:policy` and apply it, including changes to the interval and withdrawals. Until that operation completes, the Agent keeps its earlier policy. If the push could not reach it, apply again on reconnect. To disable automatic upgrades while keeping the item, remove the flag in the effective declaration and apply again. For fresh availability before the next scheduled check, ask the Hub operator to run `handspike-hub node inventory node-a --refresh` and plan again.

## Wait for the selection

The Agent reports packages against the selection the Hub last gave it. After you add, remove or change an item, the next plan can hold every item of that manager until the Agent checks in again with a report for the new selection. File changes in the same plan are not held. Plan again after a check-in, and apply once nothing is held.

## Read what is installed

`handspike state` lists each item with its installed versions, whether an update is available, whether it is declared, why it was installed and whether handspike installed it. Outdated means a newer release is known. Look for an eligible target or a hold reason. A failed lookup leaves availability unknown. For apt, if the preferred candidate exceeds the range, the update is held even if another listed version fits. An installed release can still satisfy its local drift check. Undeclared items are reported but never removed. mise reports every installed version of every tool, including tools only a project's `mise.toml` uses. apt reports every installed package, and a fresh Debian install marks many base packages as manually installed, so expect a long undeclared list; it also says when the package index was last refreshed, and without an index every update is unknown. Add `inventory: false` to a `packages.yaml` to leave undeclared items out of reports.

## Prepare Homebrew

When a Mac has no Homebrew, the plan installs the developer tools, then Homebrew, then the packages, using the inventory facts `xcode-tools`, `git` and `homebrew`. The plan holds package work while a fact is unknown. Both default installers call sudo, so a person must authorize that apply unless the Mac has full passwordless sudo.

When Homebrew is present but the managed account cannot write to it, the plan holds package work and asks the operator to fix ownership or grant write access. Sudo does not release that hold, and handspike never installs a second Homebrew. Preparing the account and its Homebrew is the operator's job, not a recipe's.

## Prepare mise

handspike uses the first mise it finds in `~/.local/bin`, Homebrew's `bin` folders, `/usr/local/bin` or `/usr/bin`. With none there, the plan installs mise into `~/.local/bin` before the mise items. That step needs no sudo. It does not put mise on the shell's PATH or activate it in a shell; a file recipe for the shell profile does that.

The plan holds mise work instead when the Node's inventory lists a `mise` somewhere else, and names its path: handspike never installs a second copy. Move that mise to a known folder, or replace the setup step. It also holds mise work while the inventory is missing, and when the managed account cannot write mise's folders.

## apt needs no preparation

handspike never installs apt and has no apt setup step. It uses `apt-get`, `apt-cache`, `apt-mark` and `dpkg-query` from `/usr/bin` only. A run refreshes the package index once, before its first apt install or upgrade. `setup` takes no `apt` key.

## Replace a setup step

To replace how a fleet installs the developer tools, Homebrew or mise, give a complete `check` and `apply` under `setup.xcode`, `setup.homebrew` or `setup.mise`. Each takes the script step's `elevation`, `checkAs` and timeout fields. Leave the step names `packages.xcode`, `packages.homebrew` and `packages.mise` unused in `scripts.yaml`.
