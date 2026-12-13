- Replace ordered roles with tags. The Hub composes Fleet, operating system, tag and Node scopes, and reports conflicting tag choices.
- Share typed values through `variables.yaml`. Use them in rendered JSON and TOML values, file modes, link targets and plain files marked `template: true`.
- Grant or remove `apply` in `grants.yaml` at any scope. The Hub checks the effective grant on each request.

### Migration

**Affected surface.** Fleet configurations with `roles`, `fleet/roles/`, `layers/role-<name>/` or literal references such as `${HOME}` in rendered values and link targets.

**Why.** Tags select declarations without giving one tag priority over another. Shared values expand once after scope composition.

**Before and after.** Replace `roles: [dev]` alongside `tags: [editor]` with `tags: [dev, editor]`. If the tags disagree on `editor.theme`, put `editor: {theme: dark}` in `layers/host-node-a/variables.yaml` for `node-a`.

**Steps.**

1. Move each `layers/role-<name>/` to `layers/tag-<name>/`, combine the Node's roles and tags under `tags`, and remove the old `fleet/roles/` declarations.
2. Resolve tag conflicts at Node scope. Keep existing Node grants or move shared choices into `grants.yaml`. Use `["!apply"]` to remove an inherited grant.
3. Escape literal references as `$${HOME}` where substitution applies. Leave ordinary plain text unchanged.

**Validation.** Run `handspike-hub node plan <node>` for each affected Node and check the planned changes before applying.
