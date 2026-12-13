- Escape literal leading exclamation marks in rendered lists by doubling each one.

### Migration

**Affected surface.** List strings starting with `!` in `.json.yaml` and `.toml.yaml` files, including exclusion patterns that previously passed through a single scope unchanged.

**Why.** A narrower scope can remove an inherited entry with a leading `!`. Literal strings need a distinct spelling, even in the first scope.

**Before and after.** To pass `!**/dist` to a program, change `includes: ["**", "!**/dist"]` to `includes: ["**", "!!**/dist"]`.

**Steps.**

1. Double each leading `!` in literal list strings. Leave plain files and the `name` field inside maps unchanged.
2. For removals, escape the target string or name in the same way and add one more `!` at the front. For example, `"!!!x"` removes `!x`.

**Validation.** Check that the rendered file contains each intended exclusion once and that a narrower scope can remove it.
