# Files and symbolic links

A scope in the Fleet configuration can supply files under `files/` and an optional `files.yaml` beside that folder.
For example, put the text of a profile in `layers/base/files/.profile` and these declarations in
`layers/base/files.yaml`:

```yaml
"~/.profile":
  mode: "0600"
"~/.vimrc":
  link: "~/.config/vim/vimrc"
"~/.old-profile":
  state: absent
```

The profile gets owner-only read and write permissions. The Agent creates a symbolic link at
`~/.vimrc` and removes the file or link at `~/.old-profile` if present. Leaving a path out of
the configuration never requests deletion.

## What a scope declares

Each key names one destination under the Node account's home, starting with `~/`. Each value
has exactly one of the three fields above. An empty document adds nothing. Paths follow
[ADR-0034](decisions/0034-an-executor-checks-every-path-as-text.md). The home itself, absolute
destinations, duplicate destinations after normalization, and paths containing a `..` part
are errors. A link target may be home-relative or absolute. The Agent expands the home on
the Node and writes an absolute target. A link can point to a missing entry. Handspike
checks the target stored in the link, without following it.

- **File.** A file under `files/` supplies the content at the corresponding path under `~/`.
  A name ending in `.json.yaml` or `.toml.yaml` supplies data merged across scopes and rendered
  without the final `.yaml`. Other files supply UTF-8 text as written. A copy and rendered
  data cannot supply the same file. Both rules apply only since the last link or absence
  at this destination.
- **Mode.** A quoted four-digit octal string from `"0400"` through `"0777"` sets the permission
  bits. Handspike rejects a mode without owner-read permission before applying it and
  explains that the Agent needs to read the file to verify its contents and check for drift.
  The file needs a content source in this scope or an inherited one. With no explicit
  mode, existing rules apply. Executable sources request 0755, other sources clear an
  executable file to 0644 and otherwise preserve existing permissions or use 0644 for a new file.
- **Link or absence.** A scope that declares either cannot also supply content for that
  destination. A narrower scope can replace an inherited file, link or absence. A link or
  absence discards earlier content and mode. A subsequent file starts fresh. While the
  destination remains a file, content and mode are inherited independently.

## Plan, apply and drift

The Hub plans from the Node's capture. It shows conversions in either direction between
regular files and symbolic links, as well as permission changes, target changes and explicit
removals. It refuses to replace a directory, a special file or a file capture could not read.
The Agent checks the entry against the plan before changing it. An already satisfied
operation needs no write. An unexpected change calls for a new plan. The Agent backs up
the entry it replaces or removes, keeping a link as a link. Replacing or removing a link
leaves its target alone. As with other executor paths, the filesystem follows links in
parent folders.

The Agent checks the state the last successful operation reached on the Node.
It keeps a hash of the file content and the requested permissions, or a hash of the link
target. A manual edit, a change on the Node to requested permissions, a missing entry or a link retargeted
by hand appears in the drift report. Conversion supersedes the previous check. Removal
retires the check under [ADR-0032](decisions/0032-operations-are-carried-out-by-formulas.md).
The next plan still compares an explicit `absent` declaration with captured state.
