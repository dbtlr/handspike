# Files and symbolic links

A scope in the Fleet configuration can supply files under `files/` and an optional `files.yaml` beside that folder.
A named recipe can also declare files, links and removals in its `files`, with
inline `content` and under the same rules. See
[Place files and settings in a checkout](fleet-configuration.md#place-files-and-settings-in-a-checkout).
The Hub refuses a symbolic link in a source path from `layers/` down, including a
link to a directory or to another source in the same checkout. The error names the
link. Use a `link` declaration to create a symbolic link on the Node.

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
the configuration never requests deletion. It only
[ends the drift check](#stop-checking-a-file-or-link) of that path.

## What a scope declares

Each key names one destination under the Node account's home, starting with `~/`. Each value
specifies a mode, link, absence or [template flag](fleet-configuration.md#share-values).
Only mode and template may appear together. An empty document adds nothing. The home itself, absolute
destinations, duplicate destinations after normalization, and paths containing a `..` part
are errors. A link target may be home-relative or absolute. The Agent expands the home on
the Node and writes an absolute target. A link can point to a missing entry. Handspike
checks the target stored in the link, without following it. A literal `~/` inside an existing
link is relative to its parent folder. It differs from the expanded absolute target even
when the displayed paths look alike.

- **File.** A file under `files/` supplies the content at the corresponding path under `~/`.
  Handspike skips `README.md`, `.gitkeep` and `.DS_Store` at every depth.
  A name ending in `.json.yaml` or `.toml.yaml` supplies data merged across scopes and rendered
  without the final `.yaml`. Other files supply UTF-8 text as written unless marked as templates. A copy and rendered
  data cannot supply the same file. Both rules apply only since the last link or absence
  at this destination.
- **Mode.** A quoted four-digit octal string from `"0400"` through `"0777"` sets the permission
  bits. Handspike rejects a mode without owner-read permission before applying it and
  explains that the Agent needs to read the file to verify its contents and check for drift.
  The file needs a content source in this scope or an inherited one. With no explicit
  mode, the plan compares content and whether the file is executable. Matching files keep
  their permissions. When writing an executable source the Agent uses 0755. For other
  sources it uses 0644 for new or previously executable files and otherwise preserves
  the existing permissions.
- **Link or absence.** A scope that declares either cannot also supply content for that
  destination. A narrower scope can replace an inherited file, link or absence. A link or
  absence discards earlier content, mode and template choice. A subsequent file starts fresh.
  While the destination remains a file, content, mode and template choice inherit independently.

After composing all scopes, Handspike rejects any file, link or removal beneath a declared
link. For example, if `~/config` links to `~/active-profile`, declare `~/active-profile/obsolete`
directly. A change at `~/config/obsolete` could otherwise reach the old target before the
link changes. Destinations still need to be home-relative, even when a link points outside
the home folder.

## Lists in rendered JSON and TOML

Scopes contribute entries to a list by union. A list of maps with a string `name` on
every entry merges by name. For example, a narrower scope can change one field of a
named entry and keep the fields it inherits.

A value that scopes supply more than once appears once. Entries keep the order in which
the scopes first supply them, from the Fleet scope to the Node, with tags in lexical
order. A named entry stays where its name first appeared. An entry that a scope removes
and a later scope adds again moves to the end.

In a YAML list, write each leading `!` of a literal string twice. To remove an
inherited string or a map entry by name, double each leading `!` in the string or
name, then prefix it with one more `!`. Quote the result so YAML reads it as text.
This rule applies to list items only. The `name` field inside a map stays literal.

| List item | Effect |
|---|---|
| `"!x"` | Remove `x` or the entry named `x`. |
| `"!!x"` | Add the string `!x`. |
| `"!!!x"` | Remove `!x` or the entry named `!x`. |
| `"!!!!x"` | Add the string `!!x`. |

For example, this declaration keeps the exclusion pattern in the rendered file.

```yaml
includes: ["**", "!!**/dist"]
```

The program receives `["**", "!**/dist"]`. A narrower scope that adds another pattern
keeps the inherited exclusion. A scope that declares `includes: ["!!!**/dist"]`
removes the exclusion and leaves `["**"]`. Plain files under `files/` need no escaping.

Handspike reads the leading `!` marks before it substitutes
[variables](fleet-configuration.md#share-values). A variable whose value starts with `!`
supplies a literal string, and `"!${tool.pattern}"` removes the value of that variable.

### What a removal reaches

A removal reaches a string or a named entry. It leaves a number, a boolean, a map without
a name and a nested list in place. A removal of an entry the list does not hold changes
nothing.

- **Strings.** A removal applies to the whole list of the scope that declares it, wherever
  the removal sits in that list. Both `[x, "!x"]` and `["!x", x]` leave `x` out. A later
  scope can add the string again.
- **Named entries.** Within the list of one scope, order decides. The entry followed by
  its removal removes it. The removal followed by the entry replaces the inherited entry.
- **An entry added after a removal starts fresh.** It keeps no field that the entry had
  before the removal.
- **An empty list is a value.** A list that loses its last entry renders as `[]`.

A scope that supplies another kind of value where it inherits a list, such as a string,
replaces the list. A list in a later scope then starts fresh.

### Lists that do not merge by name

A list merges by name only when every entry in every scope is a named map or a removal.
One other entry, such as a plain string or a map without a `name`, makes the whole list
an ordinary union. In an ordinary union each map is one whole entry, so two scopes that
supply a map with the same `name` add two entries, and a removal reaches strings only.

A map without a name and a nested list are also whole entries. Handspike first settles
the lists inside such an entry, where a repeated value appears once and a removal applies.
The outer list then keeps equal entries once. Two maps are equal when they hold the same
keys and values, in any key order. A narrower scope cannot change part of a
whole entry. It adds another entry.

A list inside a named entry follows the rules of this section across scopes.

### Tags that disagree about an entry

Tags are peers. When one tag adds a string or a named entry and another tag removes it,
composing fails. The error names the entry and both tags. To settle the entry, add it or
remove it at the Node scope. A tag that removes an entry no other tag adds needs no choice.

## What the Agent records

For each declared path the Agent records whether it exists and what kind of entry it holds.
For a regular file it records the size, permissions, executable flag and SHA-256 of the
original bytes. It also reports the path, and the hash and mode or link target, of each drift
check it keeps for a file or link. New observations omit file contents. Even a change to a single sensitive
value changes the hash. Older observations can still contain text, and replay preserves
them unchanged.

The Agent hashes up to 256 KiB per file and 512 KiB in total, in capture scope order.
Only the original bytes of files hashed in full count toward the total. A file that exceeds
either limit keeps its size alone, leaving the remaining budget for later paths. The Hub
refuses to replace a file without a hash or write one larger than 256 KiB.

## Plan, apply and drift

The Hub plans from the Node's capture. It shows conversions in either direction between
regular files and symbolic links, as well as permission changes, target changes and explicit
removals. It refuses to replace a directory, a special file or a file capture could not read.
The operation to write a file carries its desired content. The Agent checks the entry
against the plan before changing it. An already satisfied
operation needs no write. An unexpected change calls for a new plan. The Agent backs up
the entry it replaces or removes, keeping a link as a link. Replacing or removing a link
leaves its target alone. As with other executor paths, the filesystem follows links in
parent folders.

### A save during apply

The run's backup contains only a verified match for the entry the plan would
replace or remove, with the one exception below. An unexpected version stays
out of the backup even if the original returns before the next check. Outside
that exception, a planned creation adds no backup entry.
For a whole file the Agent
compares the content hash and permissions it observed. For a symbolic link it
compares the stored target. For a shared settings file it guards the bytes and
permissions of the version it read to prepare the edit. A missing entry must still
be missing when the Agent creates it, with one exception. When the plan found
nothing at the path and a step that the write waits for runs earlier in the
same run, the step may create an entry there, such as a file that a clone
supplies. The write then backs up and replaces whatever the Agent finds, and a
removal backs up and removes it. With no explicit mode, the write makes an
executable file it finds 0644 and keeps other permissions, as a planned write
does. An entry the plan found keeps the usual check.

To replace an entry, the executor exchanges the new entry with the one at the path
in one step, then checks the entry it displaced. A reader finds the old or the new
entry, and never an empty path. To remove an entry, the executor moves it aside, then
checks it. To create one, it installs a file or link only at an empty path. The same
rules apply locally and through the SSH executor.

**The volume must be able to exchange two names in one step.** APFS, ext4, XFS and
Btrfs can. Where the volume or the system cannot, a replacement fails before it
changes anything at the path, and the error says that the volume cannot replace the
file safely. Planning again does not help. Move the file to a volume that can, or
stop declaring it. Creating and removing an entry need no exchange.

**A replaced file keeps only its content and permissions.** The new file and the backup
have neither the extended attributes nor the access control list of the old one, which on
macOS include Finder tags, and neither says so. The backup of a file removed with
`state: absent` lacks them too, and it is then the only copy. To keep such metadata, do not declare
the file.

If the entry changed, the operation fails and asks for a fresh plan. The executor
restores an unexpected entry if it can do so without overwriting another save.
If it cannot restore the entry, it keeps it separately from the run's backup and
reports its recovery path. A new occupant stays in place, except where the
write accepts what a step creates, as described above. Removing a link or
restoring it leaves its target alone. If several settings share a refused write,
each affected operation fails, even if the new occupant has the requested values.
Operations on other files still verify independently.

### A crash or power loss during apply

The Agent flushes the backup and the new entry to disk before each takes its name. If
a program is killed or the power fails during a replacement, the path holds the old or
the new entry. Only a removal can leave the path empty. An entry that was at the path
can then be in a folder named `.handspike-<hash>-<random>` beside it: as `original`
from a removal, or as `new` from a replacement.

The Agent looks for such an entry when it starts, for each declared file and shared
settings file. Every later change at the path looks for it too, locally or over SSH:

- **From a removal.** If the path is empty, the entry goes back with its own content
  and permissions. A change that was planned to create the file fails and asks for a
  fresh plan.
- **From a replacement.** If the entry is the version that the change replaced or the
  one it installed, the Agent deletes it. Any other entry is a save made during the
  change. It stays in the folder, and each change at the path fails and names it.

If something else is at the path of a removed entry, or two entries were left, nothing
is moved, and each change at the path fails and names what was left. Keep the version
you want at the path, move or delete the entry that the message names, and plan again.

### What the checks do not cover

These checks cover saves at the destination path, and writes to the displaced file up
to its last check. They cannot prevent a program from continuing to write through an
open file descriptor after that check. Such a write is lost.

### Drift

The Agent checks the state the last successful operation reached on the Node.
It keeps a hash of the file content and the requested permissions, or a hash of the link
target. A manual edit, a change on the Node to requested permissions, a missing entry or a link retargeted
by hand appears in the drift report. Conversion supersedes the previous check. Removal
retires the check. The next plan still compares an explicit `absent` declaration with
captured state. If someone already removed the entry by hand, the operation in the plan
only ends the check.

#### Files that already match

The Agent also checks a file or link that matched its declaration before Handspike wrote
anything there. When the Agent keeps no check for one, the plan shows `monitor` and an
apply starts the check. The entry, its permissions and its modification time stay as they
are, and the run makes no backup. For example, the first plan over two matching files reads:

```text
node-a matches its configuration. An apply only starts checking 2 item(s) for drift, and changes none of them.
  monitor files ~/.gitconfig: already matches; start checking it for drift
  monitor files ~/.profile: already matches; start checking it for drift
Operations to send (2):
  start checking ~/.gitconfig for drift
  start checking ~/.profile for drift
```

The same plan returns the checks after the Agent loses the state it keeps, or when it no
longer holds the formula version that a check came from. It also replaces a check that
no longer fits the declaration. When you stop declaring a mode, the check for it stays while
the file has that mode. Once the mode differs, the next plan replaces the check.

For a source that is executable, the check keeps the permissions it found, so a file that
loses its executable flag is drift. Other files with no declared mode are checked for
their content alone.

Until an apply starts the check, a later edit shows as a change in the next plan, and not
as drift. If someone edits the file between the plan and the apply, the operation fails
and leaves the edit in place.

An apply that only starts checks never leaves a Node behind, because a missing check is not
work the Node is owed. If the Node is away during the apply, or an operation fails, the Hub
does not start the check by itself. Plan and apply again: the plan shows `monitor` again, or
the change if the file no longer matches. Catch-up starts missing checks only on a Node that
is behind for other work.

An apply that also makes changes can leave the Node behind for those changes. Catch-up then
plans the whole configuration again. If someone has edited a declared file since, catch-up
backs up the edit and writes the declared file.

Nothing waits for a check to start: a step that needs the file treats it as settled. No
stage of a procedure holds or sends such an operation. An apply does that, also for a
file that a stage lists.

#### Stop checking a file or link

When you take a declaration out of the configuration, the next plan shows a `remove` that
says `stop checking it for drift, and leave what is there`. An apply ends the check, and
the path leaves the next drift report. The Agent does not read or change the file or link.
To delete it, declare `state: absent` instead.

An Agent from before this operation reports no `files.retire` formula. The plan then shows
nothing for the path, and the check stays until the Agent has the formula.
