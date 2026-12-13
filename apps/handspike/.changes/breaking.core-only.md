- Remove the `capture`, `compose`, `host`, `apps`, `workspace`, and `agent` commands and the `--repo` option. The CLI now sends only `plan`, `apply`, and `state` requests to the Hub.
- Remove what handspike planned and applied for specific tools: Homebrew taps, formulae, and casks; mise and its tools; vendor installers; skills and the rules and skills of `agents/`; harness CLIs, settings, marketplaces, plugins, and MCP servers; workspace clones, their mise trust, and their T3 Code projects; shell startup files; git config keys; and macOS apps. A Node's plan now covers files and links declared through `files/` and `files.yaml`.
- Refuse a Fleet configuration that still declares a removed kind. A scope may hold `files/` and `files.yaml`. A `workspaces.yaml` is refused with a message to remove it, since nothing reads a workspace root any more, and a Node's file under `fleet/hosts` no longer takes `harnesses`.

### Migration

**Affected surface.** Scripts that run a removed command or pass `--repo`, and a Fleet configuration whose layers hold `packages.yaml`, `mise.yaml`, `apps.yaml`, `skills.yaml`, `harnesses/`, `shell/`, `git.yaml`, `repositories.yaml`, `templates.yaml`, or `workspaces.yaml`, or whose Node files declare `harnesses`.

**Why.** handspike's core keeps only its primitives, lanes, and how they compose, never a fleet's policy (ADR-0047). Each removed case comes back as a recipe or on a lane, tried on a real Node first.

**Before and after.** A layer that declared packages now declares only the files it owns:

```sh
layers/base/packages.yaml
layers/base/files/.config/tool/config
```

**Steps.**

1. Remove every layer document and folder other than `files/` and `files.yaml`, `workspaces.yaml` included, and remove `harnesses` from each Node's file under `fleet/hosts`.
2. Remove the removed commands and `--repo` from each script. To see a Node's plan, run `handspike plan` on the Node or `handspike-hub node plan` on the Hub's machine.
3. Keep the removed tools up to date by hand until their recipe or lane lands.

**Validation.** Run `handspike-hub node plan <node>` and check that it reads the configuration and plans only files and links.
