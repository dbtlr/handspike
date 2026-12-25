- Refuse the YAML tags `!!omap`, `!!set`, `!!binary`, `!!timestamp`, `!!merge` and `!!pairs` on a value in a Fleet file. A value or a declaration in them could be lost without an error. The message names the file and, in most cases, what to write instead.
- Refuse a Fleet file that a `%YAML 1.1` line applies to, because plain dates in it were lost without an error.

### Migration

**Affected surface.** Fleet files that use one of the six tags, or that start with a `%YAML 1.1` line. Merge keys (`<<`) worked only in such a file.

**Why.** Handspike lost or changed these values without an error. Without the line, `<<` is an ordinary key.

**Before and after.**

```yaml
%YAML 1.1
---
base: &base {size: 1}
tool: {<<: *base, color: true}
```

```yaml
base: {size: 1}
tool: {size: 1, color: true}
```

**Steps.**

1. Write an ordinary map for `!!omap`, a list for `!!set`, and quoted text for `!!binary` and `!!timestamp`. Remove the tag `!!merge`. For `!!pairs`, write each entry `x` that is not a map as `{x: null}`, then remove the tag.
2. Remove the `%YAML 1.1` line and write out the entries that each `<<` key merged.
3. In such a file, check the other values, such as dates, `yes`, `no`, `on`, `off`, `y` and `n`, and numbers written like `0600`, `1_000`, `1:30` or `0b11`.

**Validation.** Run `handspike-hub fleet check --fleet <folder>`, then review each Node's plan.
