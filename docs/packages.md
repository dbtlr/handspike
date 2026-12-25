# Managing packages

The Hub plans package changes from the Fleet configuration and the paired
Agent's observations. The Agent runs the package manager on its Node. Normal
package work needs no SSH route from the Hub.
See [the Mac pilot](mac-pilot.md) to apply packages and dotfiles together.

The package lane has three adapters. Homebrew manages formulae, casks and taps
on macOS. [mise](https://mise.jdx.dev) manages global tools on macOS and
Linux. apt manages Debian packages on a Linux Node that has apt.

## Declare packages

Put `packages.yaml` in a [scope](fleet-configuration.md#select-scopes-with-tags).
Each item names its `manager`. One file can declare items for every manager.

A named [recipe](fleet-configuration.md#declare-a-recipe) can also declare
packages, with the fields an item takes. The Hub places each one as an
ordinary item with the same identity, so a package declared by a recipe and
one in `packages.yaml` are one package when their declarations agree, and
planning fails when they differ. Manager-wide settings and `setup` stay in
`packages.yaml`. A [step that takes a reference](fleet-configuration.md#wait-for-a-package)
requiring a recipe's package waits for it in the same apply. The Node must
still satisfy that package's prerequisites, such as the setup step of its
manager.

Use `changesNetwork: true` on an item or a custom setup step when the change
affects connectivity. The operation requires a reviewed digest and
[fresh connection checks](network-recovery.md). Omit `autoUpdate: true`
on that item. A network hold pauses all delegated upgrades on the Node
until recovery.

The Hub automatically flags these VPN and firewall packages for an attended
apply on install, upgrade and removal. This also applies when the service
is idle or the recipe specifies `changesNetwork: false`.

| Manager and kind | Packages that require network checks |
| --- | --- |
| apt | `firewalld`, `iptables`, `iptables-persistent`, `netfilter-persistent`, `nftables`, `openconnect`, `openvpn`, `strongswan`, `tailscale`, `ufw`, `wireguard`, `wireguard-tools` |
| Homebrew formula | `openconnect`, `openvpn`, `strongswan`, `tailscale`, `wireguard-go`, `wireguard-tools` |
| Homebrew cask | `little-snitch`, `lulu`, `mullvad-vpn`, `tailscale`, `tailscale-app`, `tunnelblick` |

The list matches exact names, including apt architecture qualifiers and
Homebrew’s official qualified names. For example, `wireguard-tools:amd64`
and `homebrew/core/openvpn` match. A third-party tap, a mise tool or
a package such as `openvpn-doc` needs an explicit marker if it can change
the route. Removing a declaration only retires its check.

Remove `autoUpdate: true` from listed items before planning. An updated
Agent skips those items even under a previously applied policy and
records the hold in activity. Other eligible packages can still upgrade.
Older Agents need the updated policy or Agent before this protection
takes effect.

```yaml
mise:
  minimumReleaseAge: "7d"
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
    autoUpdate: true
    options: {minimumReleaseAge: "0s"}
  - manager: mise
    name: npm:prettier
    version: latest
  - manager: mise
    name: ripgrep
    state: absent
  - manager: apt
    name: curl
    version: ">=8 <9"
apt:
  elevation: sudo
```

Each manager validates the names, versions and options it supports. Use the
manager, kind and name together to identify an item. A narrower scope replaces
the declaration as a unit. Resolve conflicting tags at Node scope. Reject
duplicate declarations in one scope.

| Declaration | What apply does |
| --- | --- |
| Omit the version | Ensure the item is installed. Leave an installed version alone. |
| `version: latest` | Install if missing, otherwise upgrade when the manager reports an update. |
| A range, such as `">=18 <19"` | Install or upgrade within the range. A short mise version such as `"22"` follows 22.x. |
| An exact pin, such as `"22.4.1"` | Reach the named version and keep it until the declaration changes. |
| `state: absent` | Uninstall the item. For mise, keep versions that another folder's mise configuration still needs. For apt, keep the package's configuration files. |
| Withdraw the declaration | Retire the check on apply. Change nothing on the Node. |

An absence declaration needs neither an install nor an upgrade to satisfy it.
Quote versions in YAML. For mise and apt, combine comparisons with spaces.
Every comparison must hold. Use `>`, `>=`, `<`, `<=` or `=` immediately before a
version. Write an exact pin without an operator. A comparison with `=` still
uses the manager’s range rules. Handspike does not downgrade an installed
release to meet a range or pin. Resolve that conflict on the Node or change
the declaration. A range or `latest` permits upgrades on apply.

## Schedule package upgrades

Use `autoUpdate: true` only for an installed item you want the Agent to
upgrade between applies, including when it cannot reach the Hub. In the
example above only Node.js may advance independently, within 22.x. The
per-tool release delay is zero. The other tools still need an apply.

- Choose `latest` or a range, including a short numeric mise selector.
  A pin, an omitted version, an absent item and a tap cannot opt in. An
  explicit equality such as `=18.1`, even among other bounds, also cannot
  opt in. Inclusive bounds such as `>=18 <=18.9` are allowed.
- Set `packageUpdateInterval` in the Node file, for example
  `fleet/hosts/node-a.yaml`. It takes a positive whole number of seconds.
  Use `21600` for six hours. Omit it for the daily default of 86400.
  The separate `checkInInterval` determines when the Agent wakes up.
- Review `packages.updates:policy` in the plan and apply it. It replaces
  the complete permission list and interval before other package work.
  This can succeed even when a package is held. Confirm that operation
  completed in the run. An older Agent missing the formula needs an update.
- To stop automatic upgrades, apply the item with `autoUpdate: false`,
  omit the field in the winning declaration, or withdraw the declaration
  and apply. A narrower declaration replaces the entire item. Withdrawal
  also retires its drift check. Use `state: absent` only for removal.

The last applied policy stays in effect across restarts and loss of the Hub.
Editing the checkout, receiving a new capture scope or reading a plan changes
no permission. If the Hub could not deliver a policy change, **apply again
after reconnecting**. While the policy change is held, package items wait
with it so the previous permission cannot undo a new pin. The Hub can
still finish unrelated work. A new pairing drops the old policy.

On a Node with an automatic apt upgrade, the policy also covers the other
declared apt packages. Declaring, changing or withdrawing any apt package can
therefore change the policy. All package catch-up, from every manager, and
any rollout stage with package work then wait for an operator's apply. The
same happens once on each such Node after you update to the release that adds
these permissions.

The first scheduled check-in after the interval passes checks once, including
at startup after a long stop. Replacing the policy starts a new interval.
The Agent finishes a run already in progress first. An incoming run waits
for an independent pass to finish. The Agent never starts the installation of
a missing item. A scheduled apt upgrade can still install a declared package
as a dependency when that package's own permission allows the version. For mise
the Agent requires a globally active installed version. It leaves a tool used
only in a project alone. The same version constraints, release ages and
manager holds apply as on an operator apply. A scheduled apt upgrade also
[leaves every other declared package within its permission](#apt-items).

With the default apt elevation an eligible change waits for an authorized
apply, unless the Node has
[full passwordless sudo](fleet-configuration.md#use-full-passwordless-sudo).
Then the Agent refreshes the index and upgrades on its own. With `apt.elevation: user` the Agent can refresh the index and upgrade
through an existing passwordless rule. It checks the preferred candidate
again after refreshing. A password request holds work for an operator.
The Agent never retains an apply password for the next check.

### When an upgrade has an unknown outcome

An upgrade that reached its time limit, or that an Agent's restart cut off, can
still be at work. The Agent does not start it again. At the next interval it
records a `held` entry that says to check the Node, and goes on to the other
items. The same holds after a pushed change of the package whose outcome is
unknown.

Check the Node. When nothing of the upgrade still runs, apply again. The next
scheduled check clears the hold once that apply has changed the package, or has
failed with a known outcome. It also clears the hold when the upgrade had
landed after all.

One case drops this hold without an apply. The Agent keeps the hold in its log,
and a Hub that you [restored](hub-store.md#restore-a-database-on-the-same-hub) or
[rebuilt](hub-store.md#rebuild-a-hub-on-a-new-machine) can make the Agent start a
new log. The next scheduled check can then start the upgrade again. Before you
start such a Hub, check on each Node with automatic upgrades that no earlier
upgrade still runs.

### Check before the next interval

The Agent still lists installed versions at check-in. It can reuse the last
availability reading for the same selection and unchanged installed versions
until the next check. An updated apt index, a changed global mise resolution,
a policy change or a new selection can require a fresh reading sooner.
Availability can therefore lag a new release. An inconclusive lookup is
retried on the next capture. It never grants permission to upgrade.
Every independent upgrade uses a live manager reading.

To ask for fresh evidence sooner, run
`handspike-hub node inventory node-a --refresh` on the Hub. It also refreshes
package availability on a supporting Agent with a package selection.
It leaves apt's index as it is. Read `handspike state`, review the next plan
and apply to move sooner. This works even without automatic upgrades.

Use `handspike-hub node activity node-a` to follow [independent attempts and
holds](activity.md). A disconnected attempt keeps its original time and
appears once after reconnecting. Success replaces the recorded check with
the verified versions. A newer release alone never causes drift.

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
a macOS Node. Handspike leaves a native Homebrew pin in place. It checks
all installed kegs for numeric rollbacks, including formula revisions such
as `3.6.4_2`. Homebrew can list an older release as outdated. The Agent
holds that change before invoking `brew upgrade`.

### mise items

A mise item names a tool as `mise ls` lists it, with its backend prefix when
it has one: `node`, `npm:prettier`, `aqua:cli/cli` or `github:owner/repo`.
A mise item takes no kind. Keep version selectors out of the name. Two spellings are configuration
errors, because mise lists the tool under another name and Handspike could
never match the declaration to what is installed: a `core:` prefix, since mise
lists `core:node` as `node`, and tool options in brackets, since mise lists
`cargo:ripgrep[features=pcre2]` as `cargo:ripgrep`. A registry alias, such as
`nodejs` for `node` or `golang` for `go`, fails its apply for the same reason:
mise writes the tool under its own name. Handspike removes that entry from
`handspike.toml` again, keeps what was installed, and names the tool to
declare instead.

Short numeric versions follow a release line, including in existing
declarations. `"22"` follows 22.x and `"22.4"` follows 22.4.x. To stay on
one patch, name all three parts, such as `"22.4.1"`. Explicit comparisons
use dotted numbers in numeric order, so 22.10 is newer than 22.4. A native
request such as `temurin-21` or `prefix:1.2` still goes to mise as written.
Handspike leaves that request alone once mise resolves it locally.

Set `mise.minimumReleaseAge` at any scope to delay releases. A narrower
scope wins. Different tag values need a Node override. Set a tool’s
`options.minimumReleaseAge` to override the effective default. Use a whole
number and a duration unit such as `"7d"`. With neither setting, mise chooses
its own delay. The example above lets Node.js follow 22.x immediately while
other tools wait seven days. `"0s"` waives only the delay. Native mise can
filter only releases with known dates. Exact pins bypass its age filter.

For a range, the Agent selects the newest matching numeric release from
mise's age-filtered list. For `latest`, it asks `mise latest` for the release
that meets the effective age, including versions like Java's `27.0.1.1+4`.
It repeats discovery on apply, gives `mise use --pin` the exact target and
checks which installed version mise activates. If the Agent cannot establish
the target or its order relative to the active global release, availability
is unknown. During adoption Handspike checks the age of the selected release
even when a project has already installed it.
A newer release outside the range can coexist with an eligible patch inside it.

Handspike writes only `~/.config/mise/conf.d/handspike.toml`. An omitted
version adopts an installed tool offline and writes `latest`. For `latest`
and short versions Handspike restores the selector offline after installation
unless another installed version could shadow the target. A project may
already have installed a release too young for the global request.
For instance, mise selects an installed `1.7` over `1.7.1` for `jq@1.7`.
In that case and for explicit comparisons the file names the resolved
version. The Agent keeps the range in the declaration it checks, so the
next apply can still move within it. If a later project install makes mise
resolve a global selector to a release still inside the waiting period,
Handspike reports the age hold and leaves the active version in place.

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

### apt items

An apt item names a Debian binary package as `dpkg-query` lists it, such as
`curl`. A name without an architecture means the package for the Node's
native architecture, or the architecture-independent package of that name,
which dpkg lists as `all`. Add an architecture to name a foreign one, such as
`libc6:i386`. An apt item has no kind and no options. Name the real package,
not a virtual one: apt installs a provider for `mail-transport-agent`, but
dpkg lists that provider under its own name, so the apply fails its
verification.

Use one spelling for each package across scopes. On an arm64 Node,
`example` and `example:arm64` name the same package. If both survive
composition the Hub holds both declarations and leaves them out of the
new permission list. Apply the withdrawal to stop any previous permission,
then use the same spelling in every scope and apply again. A foreign
variant such as `example:armhf` remains a distinct package. Until dpkg
reports the native architecture, ambiguous pairs wait.

An apt version can be omitted, `latest`, an exact Debian pin such as
`"1:2.0-2~deb13"`, or a range. Comparisons follow Debian ordering, including
the epoch, tilde and revision. A pin requests that version explicitly.

For a range and `latest`, only the preferred candidate from `apt-cache policy`
counts. With 18.1 installed and `">=18 <19"` declared, apply can upgrade to
18.2. If apt prefers 19, the update is held even when 18.2 is listed.
The Agent checks again after refreshing the index and gives apt-get
`name=version`. A new candidate outside the range stops the operation
before installation. A missing target or a verification mismatch fails
the operation and leaves the previous recorded check in place.

An install or upgrade must preserve other pinned packages, including
declarations with an equality term. The Agent simulates the transaction
after refreshing the index. For an upgrade with the other pins installed,
it passes their installed versions to apt as exact constraints in both the
simulation and the real command. Among installs and upgrades, only a pinned
package's own operation can change its version. For example, if a client upgrade
requires library 19 and the library is pinned at 18.1, the Agent holds the
scheduled upgrade.
The next check can install a compatible client release.

For a fresh install, naming a pinned dependency in the command can mark it
as manually installed. A missing pin could also be installed as a side
effect. In either case, when protecting other pins the Agent requires a
single-package transaction with `--trivial-only`. If apt needs to change
additional packages, install the prerequisites separately and apply again.

An install or upgrade can also move other packages that have no pin. The
Agent reads each move from the same simulation, before it changes anything:

| Package that apt would also change | Scheduled upgrade | Operator's apply |
| --- | --- | --- |
| Declared with a range and `autoUpdate: true` | Allowed within the range | Allowed within the range |
| Declared with a range, without `autoUpdate: true` | Held | Allowed within the range |
| Declared `latest` with `autoUpdate: true` | Allowed | Allowed |
| Declared `latest` without `autoUpdate: true`, or without a version | Held | Allowed |
| Declared, and a [network change](network-recovery.md) | Held | Refused |
| Declared `state: absent` | Held | Allowed |
| Declared, and [waiting for a rollout stage](procedures.md#what-a-listing-holds) | Held | Refused |
| Not declared | Allowed | Allowed |

A package is a network change when you mark it `changesNetwork: true` or when
Handspike knows it as one, such as `ufw`. Only its own operation, which proves
the connection afterward, moves it. Apply that one first.

A package waits for a rollout stage while a stage lists it and has not released
the declaration as the folder now has it. That holds whatever version it
declares, and also when the package itself needs no change. Run the procedure
first. Once the stage has released the declaration, the other rows apply to
installs and upgrades.

A removal can also install or move another package, as when a third one can
depend on either of the two. Handspike refuses it when that would install or move
a declared package that is a network change or that waits for a stage. It checks
no other declaration: a range, a pin or `state: absent` never stops a removal. An
Agent from before this check does not refuse such a removal.

An undeclared dependency can therefore move to any version that apt selects.
To limit it, declare it with a range or a pin.

When a move is not allowed, a scheduled upgrade is held and an operator's
apply fails that item. The reason names the package and both versions, such
as `it would also move libexample from 18.1 to 19, outside >=18 <19`. Nothing
changes except the refreshed index. The plan does not simulate the
transaction, so it can offer an upgrade that the apply then refuses.

For an upgrade, the real command names each declared package that is
installed, or that the upgrade installs, at its simulated version. It excludes
a declared package that stays missing, if the index offers one. If the Node
changes in between, apt refuses the command or keeps to those choices.

The Agent simulates that exact command first, and refuses the upgrade when
apt would do anything more. This happens when a declared package was
installed from a local build and the index offers another build with the same
version: the reason says that apt would `replace` it. Give the local build its
own version, such as `1.0+local1`, to let other upgrades continue.

The applied policy carries these permissions, so they also hold while the Hub
is unreachable. `packages.updates:policy` in the plan lists the declared
packages without a pin that no scheduled upgrade may change. Pinned packages
are protected too, but not listed. An Agent that still has a policy from a
release without these permissions holds every eligible apt upgrade until you
apply the new policy. An older Agent protects only pins until you update it.
An Agent put back to an older build after it kept a new policy runs no
automatic upgrades, for any manager, until you update it.

Each change runs `apt-get` noninteractively, keeps a configuration file that
the operator changed when a package ships a new one, and waits up to two
minutes for another apt or dpkg process, such as Debian's daily upgrade, to
release its lock. Handspike never lets apt remove a package as a side effect.
An install or upgrade that apt can only complete by removing another package
fails without changing anything. For each `state: absent` item whose package
is installed, the Agent's package capture simulates the removal. When apt
would also remove a package that depends on it, the Hub holds the item and
names those packages. The removal checks again before it runs, and fails
without changing anything when apt would remove another package.

`state: absent` runs `apt-get remove`. It keeps the package's configuration
files and the dependencies that apt installed with it. Those dependencies
then appear as undeclared. The item is met when dpkg lists the package as not
installed, including a package of which only configuration files remain.

Handspike never changes an `apt-mark hold`. A held package's item that needs
an install, an upgrade or a removal is held, and Handspike names the hold.
Run `sudo apt-mark unhold` to release it. When dpkg reports that an earlier run was
interrupted, Handspike holds every apt change and tells the operator to run
`sudo dpkg --configure -a`.

A package counts as installed only when dpkg lists it as fully installed. One
that dpkg unpacked but did not finish configuring meets no declaration,
whatever its version, even when dpkg reports no interrupted run. Any apt
command, a removal included, makes apt finish such a package first, and fails
when it cannot. That happens to a held package and to one that waits for a
rollout stage too. So while dpkg lists any package as unfinished, declared or
not, Handspike holds every apt change on the Node, scheduled upgrades included.
It names the package, dpkg's state for it and the repair:

| What dpkg lists | Repair on the Node |
| --- | --- |
| A package it marks `reinstreq`, as after a failed unpack | Run `sudo apt-get install --reinstall <name>=<version>` with the version that dpkg lists. Without the version, apt can install a newer one than you declare. When apt has no archive of that version, make one available, or name an offered version that the declaration allows. |
| `half-installed` without that mark, as after a failed removal | Fix what made its removal script fail, then run `sudo apt-get remove <name>`. |
| Any other state, such as `unpacked` or `half-configured` | Run `sudo dpkg --configure -a`. |

Then plan again. One change can still run: a `state: absent` item removes the
unfinished package itself, when it is the only one and has no `reinstreq` mark.
dpkg refuses to remove a marked package until it is reinstalled. An Agent from
before this check reports an unfinished package as installed.

#### The package index

apt installs and upgrades from its package index, the lists that
`apt-get update` downloads. Refreshing them needs root. A run refreshes the
index once, as part of its first apt install or upgrade, through sudo like
the change itself. When the refresh fails, that operation fails, and the rest
of the run follows the ordinary rules for a failed operation: under the
default `apt.elevation`, the operation is attended, so the run stops. On a Node
with full passwordless sudo it is routine, so independent work continues. A
removal needs no refresh.

Between runs, Handspike reads the index that is already on the Node. Debian's
`apt-daily` timer usually refreshes it once a day. Handspike reports when the
index was last refreshed. When the Node has no index, Handspike reports every
package's update status as unknown. It never reads a missing index as
nothing outdated.

#### Authorize apt changes

`apt-get` cannot install, upgrade or remove a package without root, so every
apt change runs `apt-get` through sudo. That is a fact about the tool, not a
policy. A plan can also contain an apt item that changes no package, such as one
that takes an installed package under management or stops checking one. That
work runs no `apt-get`, so it declares no need for sudo. A
[network change](network-recovery.md) still waits for its reviewed digest, and a
listed package for its stage. If the package is
gone by the time the work runs, or the index offers a newer version that the
declaration allows, the Agent tries to install it, and the item fails as
needing sudo unless the Node's rules allow that. In the same way the Agent tries
to remove a package declared absent that is back by then. Choose when the Hub
needs an operator's authorization for apt changes with `apt.elevation` in `packages.yaml`. A narrower scope replaces
the value, as for `inventory`.

| `apt.elevation` | What the Hub does |
| --- | --- |
| `sudo` (default) | Treats every apt change that the plan expects as a declared need for sudo: holds it until an operator [authorizes one apply](fleet-configuration.md#authorize-one-apply), and marks it attended. On a Node with [full passwordless sudo](fleet-configuration.md#use-full-passwordless-sudo), sends it with ordinary work. |
| `user` | Treats the Node's sudo rules as granting `apt-get` to the managed account without a password, so the need for authorization is unknown. Sends apt changes with ordinary work. A change that asks the password helper for a password fails as needing sudo, and from then on the Hub holds it as a [discovered need](fleet-configuration.md#authorize-one-apply) until an apply completes it: an authorized one, or one an operator starts once the Node has full passwordless sudo. |

Choose `user` for a Node whose rules let the managed account run `apt-get`
without a password, and not every command. The Node's sudo rule
must let the account set `DEBIAN_FRONTEND` for `apt-get`, as
`user ALL=(root) NOPASSWD:SETENV: /usr/bin/apt-get` does. Without `SETENV`,
sudo refuses the variable and every change fails. Handspike reads apt state
as the managed account in either mode.

**A passwordless rule for `apt-get` amounts to full root access.** `apt-get` can
run any command as root, through its options or through the scripts of a package
that it installs, so every program that runs as the managed account can too.
The rule saves the operator from authorizing each change. It does not limit
what the account can do. On a Node where the managed account must not have
passwordless root, do not add this rule, remove it if it is there, and keep the
default, `sudo`. The setting alone does not protect the Node: while the rule is
there, the account has root under either value. `node adopt` under the server
pattern refuses an account with any passwordless rule, this one included.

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
unknown otherwise. The Agent checks declared tools individually and asks
mise about other globally requested tools with `mise outdated`. These
checks run online. Failed update lookups preserve the installed inventory
and leave availability unknown.

apt's installed list comes from `dpkg-query` and holds every package
that dpkg lists as present, an unfinished one too, each with its architecture. The Agent also reports each package that
dpkg has not finished installing or removing, with dpkg's state for it. It reports those
for the whole Node, also under `inventory: false`, when the Node declares an apt
item. A package that `apt-mark` lists as
manually installed is a direct request, and one it lists as automatically
installed is a dependency. A Debian install marks many base-system packages
as manual, so expect a long undeclared list on a fresh Node. A package has an
update when the index offers a newer version than the installed one. That
check runs offline against the index on the Node.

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
overrides it, the entry stops resolving locally or the active release no
longer meets the declaration. An apt item drifts when the package disappears,
when dpkg no longer lists it as fully installed, or when its installed version
violates the range or pin. A newer release in the
index alone causes no drift. Removing a package retires its check, so a later
reinstall is not drift. The next plan still compares a `state: absent`
declaration with what is installed.

Handspike runs mise from the root folder, with mise's default folders for the
managed account and without running a configuration's `[env]` scripts. Every
read runs offline except the update check. It sees the global mise files and
the `conf.d` folder. A `mise.toml` in the home folder or in any other folder
applies in that folder and the folders below it. Handspike neither reads nor
reports one as an override.

## Prepare a package manager

A declaration that needs Homebrew or mise selects that manager's default
setup recipe. apt has none. An unknown prerequisite holds dependent work. Each
installer checks again on the Node. Homebrew and mise run as the managed
account. apt reads as the managed account and changes through sudo.

The fleet can replace a default Bash step under `setup` in `packages.yaml`.
The keys are `xcode`, `homebrew` and `mise`. Each replacement supplies a
complete `check` and `apply` pair with the script step's account and timeout
options. Leave the step names `packages.xcode`, `packages.homebrew` and
`packages.mise` free in `scripts.yaml` and `recipes.yaml` when a Node declares
packages, in `packages.yaml` or in a recipe.
Keep updates to the tools in the setup recipe. A fleet can check a required
tool version and supply its update command without changing package policy.

Never install a second copy of a package manager to work around a problem
with the first. Distinguish installation, visibility and write access.

### Homebrew

On a Mac without Homebrew, the Hub checks the paired Agent's current
inspection for Git and the Xcode Command Line Tools. It plans missing
developer tools before Homebrew and Homebrew before packages. Use the
[one-run sudo approval](fleet-configuration.md#authorize-one-apply) for setup
that requires it. A Mac with
[full passwordless sudo](fleet-configuration.md#use-full-passwordless-sudo)
needs no approval.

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

### apt

apt has no setup step. Handspike never installs apt. It uses `apt-get`,
`apt-cache`, `apt-mark` and `dpkg-query` from `/usr/bin` and never a copy
found only on PATH. On a Node without them, such as a Mac or a Linux distribution without
apt, the Hub holds apt items and says that apt is not present. `setup` takes no
`apt` key.

## Read package state

Run `handspike state` to compare installed versions with the manager’s
candidate. **Outdated** means a newer release is known. **Eligible** names
an update the declaration allows. A **held** update includes its reason.
**Update unknown** means the lookup did not establish availability.
Eligibility still requires the run’s normal permissions. A successful
apply replaces the recorded check with the verified result.

The Hub reports the latest package observations for the Node, including
installed versions, outdated items, declaration status, install reason and
evidence of installation by Handspike. Set `inventory: false` in
`packages.yaml` to omit undeclared items from background reports for every
manager. The Agent still observes the items needed to manage declarations and
retire checks. The Hub sends the selection and per-cask choices in the capture
scope. A missing or stale selection cannot establish absence. Keep existing
reports readable when a peer has no package support, no mise support or no
apt support.
Leave package work pending until the Agent can report and carry out the
requested operations.
