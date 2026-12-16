- Follow short mise versions and explicit mise and apt comparison ranges on apply. Set a scoped mise release delay and override it for individual tools.
- Show candidates, eligible targets, unknown updates and hold reasons in `handspike state`.

### Migration

**Affected surface.** Existing short numeric mise versions in `packages.yaml`.

**Why.** Short versions now follow their release line when an operator applies the recipe.

**Before and after.** A declaration of `"22"` previously kept an installed 22.x release. It now permits upgrades within 22.x. Use `"22.4.1"` to keep that exact release.

**Steps.**

1. Check installed versions with `handspike state`.
2. Replace each short selector that must stay fixed with the precise installed version.

**Validation.** Run `handspike plan` after the next check-in and check each proposed package change.
