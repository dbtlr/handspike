# Managing packages

The Hub plans package changes from the Fleet configuration and the paired
Agent's observations. The Agent runs the package manager on its Node. Normal
package work needs no SSH route from the Hub.
See [the Mac pilot](mac-pilot.md) to apply packages and dotfiles together.

## Declare packages

Put `packages.yaml` in a [scope](fleet-configuration.md#select-scopes-with-tags).
This example uses the Homebrew adapter on macOS.

```yaml
items:
  - manager: brew
    name: hello
  - manager: brew
    name: python@3.13
    version: latest
  - manager: brew
    name: firefox
    version: latest
    options: {kind: cask, greedy: true}
  - manager: brew
    name: example/tools
    options: {kind: tap}
  - manager: brew
    name: tree
    state: absent
```

Each manager validates the names, versions and options it supports. Homebrew
uses the exact formula or cask name, including any version or channel in the
name. The default kind is `formula`. A tap uses its `owner/repository` name.
Use the manager, kind and name together to identify an item. A narrower
scope replaces the declaration as a unit. Resolve conflicting tags at Node
scope. Reject duplicate declarations in one scope.

| Declaration | What apply does |
| --- | --- |
| Omit the version | Ensure the item is installed. Leave an installed version alone. |
| `version: latest` | Install if missing, otherwise upgrade when Homebrew reports an update. |
| `state: absent` | Uninstall the named formula or cask, or untap the named tap. |
| Withdraw the declaration | Retire the check on apply. Keep the item installed. |

An arbitrary version or range is a configuration error. A tap has no version.
Only a cask can request `greedy: true`. Use that choice for both the outdated
check and the upgrade of that cask. It never requests an upgrade by itself.
An absence request needs neither an install nor an upgrade to satisfy it.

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
coverage. Homebrew can omit installed formulae from its metadata response.
A failed listing cannot establish that nothing is installed. A failed capture
refuses planning. Keep tap URLs and raw installer output out of reports.

Package observations are a capture source in the Agent’s state-shift log.
The separate [machine inventory](machine-inspection.md) supplies setup facts.

On macOS, report Homebrew packages by default wherever Homebrew is present,
even before the first declaration and after the last one is withdrawn.
The fleet can opt out of reporting undeclared items. An opt-out cannot turn an
unobserved package into a missing one.

The Hub plans operations and tracks which Nodes still owe work. The Agent
probes before changing anything and verifies the result afterward. It checks
the recorded local state for drift without looking up newer releases. On a
second plan with the same declarations and settled observations, no operation
is needed.

## Prepare Homebrew

A declaration that needs Homebrew selects the default setup recipe. On a Mac
without Homebrew, the Hub checks the paired Agent's current inspection for Git
and the Xcode Command Line Tools. It plans missing developer tools before
Homebrew and Homebrew before packages. An unknown prerequisite holds dependent
work. Each installer checks again on the Node. Use the
[one-run sudo approval](fleet-configuration.md#authorize-one-apply) for setup
that requires it. The package manager runs as the managed account.

The fleet can replace either Bash step under `setup` in `packages.yaml`.
The keys are `xcode` and `homebrew`. Each replacement supplies a complete
`check` and `apply` pair with the script step's account and timeout options. Leave
the step names `packages.xcode` and `packages.homebrew` free in `scripts.yaml`
when using `packages.yaml`.
Keep updates to the tools in the setup recipe. A fleet can check a required
tool version and supply its update command without changing package policy.

Use an existing Homebrew installation in place, including one outside the
Agent's PATH. Distinguish installation, visibility and write access. When
another account owns Homebrew, warn and leave ownership and permissions alone.
If the managed account cannot write, hold package changes and tell the
operator to grant write access or change ownership. Supplying sudo for a run
does not release that hold. Once the account can write, the owner need not
change. Never install a second copy to work around a permissions problem.

## Read package state

The Hub reports the latest package observations for the Node, including
installed versions, outdated items, declaration status, install reason and
evidence of installation by Handspike. Set `inventory: false` in
`packages.yaml` to omit undeclared items from background reports. The Agent
still observes the items needed to manage declarations and retire checks.
The Hub sends the selection and per-cask choices in the capture scope.
A missing or stale selection cannot establish absence. Keep existing reports
readable when a peer has no package support. Leave package work pending until
the Agent can report and carry out the requested operations.
