# Keys in shared settings files

Read this when you manage one setting inside a JSON, TOML or YAML file that a program or a person also writes, such as an editor's `settings.json`. To own the whole file, supply it under `files/` instead: see [files and links](files.md).

## Declare a key

`keys.yaml` maps a declaration name to the key it manages. The name is yours and only identifies the declaration across scopes.

`layers/base/keys.yaml`:
```yaml
color-scheme:
  path: ~/.config/editor/settings.json
  format: json
  key: [display, theme]
  hold: enforce
  value: "${editor.theme}"
extra-plugins:
  path: ~/.config/editor/settings.json
  format: json
  key: [plugins]
  hold: contain
  value: [format]
```

`layers/base/variables.yaml`:
```yaml
editor:
  theme: dark
```

- **`path`** is the file, under `~/`.
- **`format`** is `json`, `toml` or `yaml`. Use one format per file.
- **`key`** lists the keys from the root down. `[display, theme]` is `display.theme`. A key containing a dot stays one entry of the list.
- **`value`** is the value to hold. It can be a scalar, a map or a list, and can use `${variable}` references.
- **`hold`** says how firmly:

| Hold | Effect |
| --- | --- |
| `enforce` | Set the value, and correct any later change. |
| `default` | Set the key if it is missing. Keep a different existing value and report it as a difference, not drift. |
| `contain` | Keep the listed elements or map entries present, beside what other writers add. |

## Across scopes

Scopes add to a declaration by its name. `path`, `format`, `key`, `hold` and a scalar `value` take the narrowest scope's value, and two tags that disagree need a Node override. A map `value` merges and a list `value` takes the union, with the removals described in [files and links](files.md#lists-in-rendered-data).

`layers/tag-lint/keys.yaml`:
```yaml
extra-plugins:
  value: [lint]
```

A Node tagged `lint` keeps both `format` and `lint` in `plugins`.

## Rules

- After composing, two declarations in one file cannot manage the same key, or a key and one of its ancestors.
- A file managed by key cannot also be a whole file, a link or an absence, or sit beneath a declared link.
- The Agent keeps unrelated content, comments and formatting, and backs up the file it changes. When it cannot edit a document unambiguously, it reports why and leaves the file alone.
- A value that was already there before handspike set it stays someone else's. Withdrawing a declaration removes only what the Agent added and can still verify. It leaves the rest, including later outside edits.
