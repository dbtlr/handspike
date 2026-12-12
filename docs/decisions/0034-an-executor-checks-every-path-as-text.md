---
type: adr
title: "ADR-0034 - An executor checks every path as text, and a `..` part rejects"
description: "Every path an executor's file methods take goes through one rule that reads only the path's text: it must start with `/`, a `..` part rejects, and empty parts and `.` parts are dropped. What is left goes to the filesystem as written."
status: accepted
created: 2026-11-26
modified: 2026-12-11
---
# ADR-0034 - An executor checks every path as text, and a `..` part rejects

## Context

Every file change on a Node goes through an executor's file methods ([ADR-0032](0032-operations-are-carried-out-by-formulas.md)). A path can be written so that its text and the filesystem disagree about what it names:

- `/a/L/../x`, where `L` is a symbolic link to `deep/sub`, is `/a/x` as text and `/a/deep/x` to the filesystem, which follows the link before it applies the `..`.
- `/a/L/`, where `L` is a link to a folder, names the folder to the filesystem and the link to code that splits the text. On macOS, a recursive removal of `/a/L/` deletes the folder the link points at.
- `/a/D/..` and `/a/D/.` name a folder that is not the last name in the text, so a check on the path's folder judges the wrong one. A recursive removal of `/a/D/..` empties `/a`.
- `/a/missing/../f` names nothing until `missing` exists. A write that first creates the missing folders then replaces `/a/f`.
- `a/b`, the empty string, and a `~/` path nobody expanded are resolved against whatever folder the process runs in.

Code that calls an executor adds its own disagreements when it builds a path with a function that applies `..` as text, such as `path.join`.

A rule that each file method applies in its own way covers the shapes its author thought of. A rule that asks the filesystem has to be carried out wherever the executor acts, and an executor also acts over SSH, where the Hub holds the path and the change happens on another machine.

## Decision

One function, `executorPath`, gives the path that an executor's file methods act on. It reads only the text of the path it is given:

1. The path must start with `/`. It must be well-formed Unicode, with no unpaired surrogate, and hold no NUL character. Anything else rejects: the empty string, a relative path, and a `~` path that was not expanded.
2. A `..` part rejects, wherever it is.
3. Empty parts and `.` parts are dropped. So `/a//b`, `/a/./b`, `/a/b/`, and `/a/b/.` all become `/a/b`, and `//` and `/.` become `/`.

The result goes to the filesystem as written. The rule resolves no symbolic link: a link on the way to the last part is followed by the filesystem, and each method states whether it follows a link at the last part. A trailing slash never makes a method follow one.

**What goes through the rule.** Every path argument of a file method, the working folder of a program the executor runs, a program that is given as a path and not as a bare name, and the executor's home when the executor is made. `resolvePath` makes a `~` or `~/` path absolute by putting the home and the rest together as text, then applies the rule. A program's arguments are not paths to the executor: they reach the program as given ([ADR-0017](0017-handspike-drives-native-tools.md)).

**A home-relative path,** `~` or one that starts `~/`, is how the Fleet configuration and a plan name a path before a Node's home is known. `declaredPath` takes a path that is absolute or home-relative and gives a path of the same kind. An absolute path goes through the rule. For a home-relative path, the rule is applied to what comes after the `~`, with nothing there standing for `/`: the home itself, written `~`, `~/`, or `~/.`, is given as `~`, and any other path as `~/` and the rest. Anything else rejects, such as `~user` or `a/b`. Only `resolvePath` makes a home-relative path absolute.

**A path under another** is built with `childPath(folder, name)`. The folder goes through `declaredPath`, so the result is absolute or home-relative as the folder is. The name is one part, or several separated by single slashes, and each part must be a name: an empty name, an empty part, `.`, and `..` reject, and so does a name that starts or ends with a slash. Code that builds a path that reaches an executor, wherever that code is, uses `childPath` for every path it builds under another, and never concatenation or a function that normalizes text. A name that is empty would otherwise give the folder itself, and one that holds `..` would leave it. The one use of concatenation is to name an entry beside a path, as a staging folder is named: a suffix that is not empty and holds no slash, added to an absolute path that the rule gave and that is not `/`.

**The root.** The methods that change files reject the root, `/`.

**Spelling.** The rule compares nothing: two spellings of one name that differ only in case, or in Unicode form, are two paths to it. On a volume that ignores the difference, as macOS volumes do by default, they reach one entry. `physicalPath`, which names an entry for a backup, spells every folder it resolves, and a last part that exists and is not a symbolic link, as the filesystem's real path spells it. On macOS that is the spelling the volume stores, so two spellings of a file or a folder that exists name one backup.

## Considered options

- **Resolve a `..` on disk.** The rule would resolve each path's folder through the filesystem and return a physical path for every method and caller to build on, so `/a/L/../x` keeps the filesystem's meaning. Rejected because the rule would then read the filesystem, an SSH executor would have to reproduce it on the far machine, and every caller would have to build on the returned path. Nothing handspike builds contains a `..`.
- **Reject a trailing slash and a trailing `.`.** Nothing would be reinterpreted. Rejected because a trailing slash is a common way to write a folder, and dropping it is safe: the path then names the last name in its text, which for a link is the link.
- **Give a trailing slash the filesystem's meaning,** which is to follow a link and require a folder. Rejected because a removal or a move would then act on what a link points at.
- **Make the rule fold spellings,** so that two spellings of one name become one path everywhere. Rejected because the rule would read the filesystem, and because a name that does not exist yet has no stored spelling. The stored spelling is reported where a name has to be compared, by `physicalPath`.

## Consequences

- A path with a `..` part fails with an error that names the path, whether the Fleet configuration declares it or a formula reads it from the Node, as the git config formula reads `XDG_CONFIG_HOME`. A formula reports a path it read from the Node that fails the rule as a state it does not know ([ADR-0032](0032-operations-are-carried-out-by-formulas.md)).
- A path the Fleet configuration declares, such as the workspace root, is checked with `declaredPath` when the configuration is read, so it fails the plan and not the apply.
- In a method that keeps a link at the last part, `/a/L/` names the link `L`. A removal of it removes the link and leaves the folder.
- The rule takes no options. Whether a link at the last part is followed is set by the method, and by `follow` where a method has it.
- Two spellings are still two paths in three cases, on a volume that ignores the difference: a symbolic link at the last part written in another spelling than the stored one; an entry that a program renames to another spelling during a run; and a name that is absent when a run first backs it up and is then created in another spelling. A backup can then hold an entry twice, or hold one the run made. It never loses what it saved.
- On a Linux volume that ignores case, the filesystem's real path can keep the spelling it was given, and there a second spelling is a second path, with the same outcome.
- A backup folder on a volume that ignores the difference cannot hold two sources that differ only in spelling, as two files on a volume that keeps them apart do: the second is not saved.
- A program the executor runs sees a `PATH` without the entries that do not start with `/`, whether the account's environment or the run set it. A relative entry is looked up in the working folder, which can be a workspace nobody has trusted yet, by the executor for a bare program name and by the program for whatever it starts in turn.

## Changelog

- 2026-12-11: The workspace root in the example above is no longer a declared path. Layers now refuse `workspaces.yaml`. The path rule still applies to files declared under `files/`, such as `~/.zshrc`.
