---
type: adr
title: "ADR-0034 - An executor checks every path as text, and a `..` part rejects"
description: "Every path an executor method takes goes through one rule that reads only the path's text: it must start with `/`, a `..` part rejects, and empty parts and `.` parts are dropped. What is left goes to the filesystem as written."
status: accepted
created: 2026-11-26
modified: 2026-11-26
---
# ADR-0034 - An executor checks every path as text, and a `..` part rejects

## Context

Every file change on a Node goes through an executor's file methods ([ADR-0032](0032-operations-are-carried-out-by-formulas.md)). A path can be written so that its text and the filesystem disagree about what it names:

- `a/L/../x`, where `L` is a symbolic link to `deep/sub`, is `a/x` as text and `deep/x` to the filesystem, which follows the link before it applies the `..`.
- `a/L/`, where `L` is a link to a folder, names the folder to the filesystem and the link to code that splits the text. On macOS, a recursive removal of `a/L/` deletes the folder the link points at.
- `a/D/..` and `a/D/.` name a folder that is not the last name in the text, so a check on the path's folder judges the wrong one.
- `a/b`, the empty string, and a `~/` path nobody expanded are resolved against whatever folder the process runs in.

When each method handled these shapes itself, a fix for one shape left the next: a removal of `a/D/..` emptied the folder above `D`, a write to `a/missing/../f` created `missing/` and then replaced `a/f`, and a move onto `a/L/` emptied the folder `L` pointed at. Code that calls the executor added its own disagreements by building paths with functions that apply `..` as text.

An executor also runs over SSH, where the Hub checks a path on one machine and the change happens on another. A rule that asks the filesystem would have to be carried out there too.

## Decision

One function, `executorPath`, gives the path that every executor method acts on. It reads only the text of the path it is given:

1. The path must start with `/`, and must not hold a NUL character. Anything else rejects: the empty string, a relative path, and a `~` path that was not expanded.
2. A `..` part rejects, wherever it is.
3. Empty parts and `.` parts are dropped. So `a//b`, `a/./b`, `a/b/`, and `a/b/.` all become `a/b`.

The result goes to the filesystem as written. The rule resolves no symbolic link: a link on the way to the last part is followed by the filesystem, and each method states whether it follows a link at the last part. A trailing slash never makes a method follow one.

`resolvePath` makes a `~` or `~/` path absolute by putting the home and the rest together as text, then applies the same rule. The executor's home goes through the rule when the executor is made. So does the working folder of a program the executor runs.

Code that calls an executor builds a path under another by concatenation, such as `${folder}/${name}`, and never with a function that normalizes text, such as `path.join`. The rule then sees a `..` that the name brought, and rejects it.

The methods that change files reject the root, `/`.

## Considered options

- **Resolve a `..` on disk.** The rule would resolve each path's folder through the filesystem and return a physical path for every method and caller to build on, so `a/L/../x` keeps the filesystem's meaning. Rejected because the rule would then read the filesystem, an SSH executor would have to reproduce it on the far machine, and every caller would have to build on the returned path. Nothing handspike builds contains a `..`, so the only loss is a declared path that an operator wrote with one.
- **Reject a trailing slash and a trailing `.`.** Nothing would be reinterpreted. Rejected because a trailing slash is a common way to write a folder, and dropping it is safe: the path then names the last name in its text, which for a link is the link.
- **Give a trailing slash the filesystem's meaning,** which is to follow a link and require a folder. Rejected because a removal or a move would then act on what a link points at.
- **Report each entry's stored spelling,** so that two spellings of one name on a volume that ignores case become one path. Rejected because the rule would read the filesystem, and because a name that does not exist yet has no stored spelling to report.

## Consequences

- A declared path with a `..` part fails with an error that names the path. The operator writes the path without it.
- In a method that keeps a link at the last part, `a/L/` names the link `L`. A removal of it removes the link and leaves the folder.
- The rule takes no options. Whether a link at the last part is followed is set by the method, and by `follow` where a method has it.
- Two spellings of one name that differ only in case, or in Unicode form, are two paths. On a volume that ignores the difference, as macOS volumes do by default, they reach one entry. A backup then holds an extra or a later copy of that entry; nothing that existed before the run is lost. A fleet's configuration names each file by one spelling.
