# Files and links

Read this when you supply a whole file, set its mode, render JSON or TOML from data, create a symbolic link, or remove a file.

## Supply a file

Put the file under a scope's `files/` folder, at its path below the home folder. `layers/base/files/.config/tool/config` supplies `~/.config/tool/config`. That is the whole declaration: the Agent writes the file's text as it is, including any final newline. The file must be UTF-8 text. The plan reports any other file as one handspike cannot write yet, and writes nothing for it. A narrower scope that supplies the same path replaces the content. To let each scope add a piece instead, [make the file a template with one variable per piece](shell-and-git.md#build-one-file-from-several-scopes). The Hub skips any file named `README.md`, `.gitkeep` or `.DS_Store` at every depth, including under `files/`, so the Fleet configuration cannot supply a file with one of those names.

Add `files.yaml` beside `files/` to give the file a mode or mark it as a template. Each key is a destination starting with `~/`.

`layers/base/files.yaml`:
```yaml
"~/.ssh/config": {mode: "0600"}
"~/.config/tool/version": {template: true}
"~/.vimrc": {link: "~/.config/vim/vimrc"}
"~/.old-profile": {state: absent}
```

`layers/base/files/.ssh/config`:
```text
Host *
  AddKeysToAgent yes
```

`layers/base/files/.config/tool/version`:
```text
${tool.version}
```

`layers/base/variables.yaml`:
```yaml
tool:
  version: "2.1"
editor:
  theme: dark
```

- **`mode`** is a quoted four-digit octal string from `"0400"` to `"0777"`, with owner read. Without a mode the Agent matches only whether the file is executable: it writes 0755 for an executable source, 0644 for a new file or one replacing an executable file, and otherwise keeps the existing permissions.
- **`template: true`** substitutes `${variable}` references in the file's text. Without it the text stays literal. A narrower scope can set `template: false`.
- **`link`** makes the destination a symbolic link to the target, which can be home-relative or absolute. The target may be missing. The Agent checks the link's stored target and never follows it.
- **`state: absent`** removes the file or link if it is there.

`mode` and `template` can appear together, and both need content from this scope or a wider one. A `link` or `state: absent` stands alone, replaces whatever wider scopes declared for that destination, and cannot share a scope with content for that path.

Leaving a path out never deletes it. After composing, nothing may be declared beneath a declared link: declare `~/target/file`, not `~/link/file`.

## Render JSON or TOML from data

A file under `files/` whose name ends in `.json.yaml` or `.toml.yaml` holds data. Scopes merge it, and the Agent writes it as JSON or TOML without the final `.yaml`. One destination is either copied or rendered, never both.

`layers/base/files/.config/tool/settings.json.yaml`:
```yaml
theme: "${editor.theme}"
plugins: [format]
```

`layers/tag-lint/files/.config/tool/settings.json.yaml`:
```yaml
plugins: [lint]
```

With the variables above, a Node tagged `lint` gets `{"theme": "dark", "plugins": ["format", "lint"]}`. A rendered file is handspike's alone. To manage one setting in a file that other programs also write, use a [key](keys.md).

## Lists in rendered data

Scopes add list entries by union, and an entry that appears more than once is kept once. A list of maps that all have a string `name` merges by name, so a narrower scope can change one field of a named entry.

To remove an inherited string, or a named entry, write it prefixed with `!` and quoted. To add a string that really starts with `!`, double the leading `!`.

| List item | Effect |
| --- | --- |
| `"!x"` | Remove `x`, or the entry named `x`. |
| `"!!x"` | Add the string `!x`. |
| `"!!!x"` | Remove `!x`. |

A removal never touches a number, a boolean, a map without a name or a nested list. Plain files under `files/` need no escaping.

## Limits

The Agent hashes files up to 256 KiB each and 512 KiB in total, and the Hub refuses to write a file larger than 256 KiB. It never replaces a directory, a special file or a file it could not read. The plan says so instead.

## Drift

After an apply, the Agent checks each file's content hash and requested mode, and each link's target. A manual edit on the Node, a changed mode, a missing file or a retargeted link appears as drift in `handspike state`, and the next apply corrects it. For a file or link that already matched, the plan shows `monitor`: an apply starts the check and changes nothing on the Node. After you withdraw a declaration, the plan shows `remove` with `stop checking it for drift, and leave what is there`: an apply ends the check, and the file or link stays.
