- Remove the `capture`, `compose`, `host`, `apps`, `workspace`, and `agent` commands and the `--repo` option. Use `plan`, `apply`, and `state` to work through the Hub.
- Replace tool-specific configuration with fleet recipes. Remove the old workspace root and the `harnesses` field from Node declarations.

### Migration

**Affected surface.** Scripts using the removed commands or `--repo`, Node files declaring `harnesses`, and layers using the old tool-specific formats.

**Why.** The fleet chooses its tools and workflows. Handspike supplies reusable primitives, lanes and the means to combine them.

**Before and after.** A layer that used `mise.yaml` for global tools can declare them in `packages.yaml`. A workspace checkout can use a script step in place of `workspaces.yaml`.

**Steps.**

1. Replace the removed commands and `--repo` in scripts. Use `handspike plan` for the caller’s Node or `handspike-hub node plan <node> --fleet <folder>` on the Hub.
2. Move package declarations to the current `packages.yaml` format. Express other setup with files, links, shared keys or script steps.
3. After migrating their contents, remove the old `mise.yaml`, `apps.yaml`, `skills.yaml`, `harnesses/`, `shell/`, `git.yaml`, `repositories.yaml`, `templates.yaml` and `workspaces.yaml` entries from layers. Remove `harnesses` from Node files under `fleet/hosts`.

**Validation.** Run `handspike-hub node plan <node> --fleet <folder>` for each affected Node. Check the proposed and held operations against its intended setup.
