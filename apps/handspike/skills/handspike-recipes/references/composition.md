# Composition: scopes, tags, variables and grants

Read this when you decide which scope a declaration goes in, share a value between declarations, or settle a conflict between tags.

## Scopes

For each Node the Hub reads these folders under `layers/`, widest first. It skips a folder that does not exist.

1. `base/`
2. `os-<os>/`, from the Node's `os`
3. `tag-<tag>/` for each tag, in lexical order
4. `host-<node>/`

A tag needs no registry: listing it in a Node file is enough. Put a declaration in the widest scope that is true for every Node it reaches. Put anything specific to an operating system in `os-darwin/` or `os-debian/`, and anything for one Node in `host-<node>/`.

How scopes combine:

- **A single value**, such as a mode, a key's `hold` or a scalar variable: the narrowest scope that sets it wins.
- **A map**, such as variables, a key's map `value` or rendered JSON or TOML data: merged recursively, key by key.
- **A list**, such as a key's list `value` or a list in rendered data: the union of every scope's entries, with removals. See [files and links](files.md#lists-in-rendered-data).
- **A script step, a package, a named recipe or a recipe use** is replaced whole by a narrower scope that declares the same one.

Tags are peers. When two tags set the same single value differently, or one adds a list entry that another removes, the plan fails and names both tags. Settle it at Node scope, in `layers/host-<node>/`. Sorting order never picks a winner.

## Variables

Put a map in `variables.yaml` in any scope. A variable's name is its path through the map, joined with dots. Leaves are strings, finite numbers or booleans. Use nested keys: a key containing a dot is an error.

`layers/base/variables.yaml`:
```yaml
editor:
  theme: dark
tool:
  version: "2.1"
```

`layers/tag-design/variables.yaml`:
```yaml
editor:
  theme: light
```

Variables compose like any map, so a Node tagged `design` gets `light`. Refer to one as `${editor.theme}`.

- **Where references work:** rendered JSON and TOML values, file modes, link targets, key values, inputs of standalone and repeated steps, repeat entry values, text in the `with` of a top-level recipe use or its additions, and plain files marked `template: true` in `files.yaml`. Inside a named recipe, step inputs, file destinations, link targets, file content, key paths and values, a package's name and version, and a job's key, command, arguments and log can name only the recipe’s inputs. Pass fleet variables through `with`.
- **Where they never work:** tags, grants and Bash source. Names and destination paths take none either, except inside a named recipe, where a file destination, a package's name and a job's key can name the recipe's inputs.
- **Types:** a reference that fills a whole structured value keeps the variable's type. Inside text it supplies text.
- **Once:** substitution happens once, and values are never evaluated. Write `$${HOME}` for a literal `${HOME}` in a field that substitutes. A variable's own text is not one: `${HOME}` there stays as written.
- **Missing:** a reference to a variable that does not exist fails the plan, naming the variable and the declaration.

There are no conditionals. To vary a value by Node, set it in a narrower scope.

## Grants

`grants.yaml` holds a list. `[apply]` lets each matching Node's CLI apply its own plan. A narrower scope removes the grant with `["!apply"]`. The `grants` field of a Node file counts as Node scope. Giving and removing `apply` in the same scope is an error. Reading a Node's own plan and state needs no grant.

`layers/tag-workstation/grants.yaml`:
```yaml
[apply]
```
