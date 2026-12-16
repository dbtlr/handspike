---
type: adr
title: "ADR-0039 - A native tool gets the declared value as written, and a path compares in one form"
description: "Handspike hands a native tool exactly what is declared, with no guard, rewrite, or refusal that takes a choice from the tool. To decide whether an item is settled, the declared value and the value found on the Node are both put in the form captured state is kept in, with the Node's home written as ~/, so a ~/ path and its full form are one value."
status: proposed
created: 2026-11-30
modified: 2026-12-15
---

# ADR-0039 - A native tool gets the declared value as written, and a path compares in one form

## Context

Handspike drives native tools rather than replacing them ([ADR-0017](0017-handspike-drives-native-tools.md)). While `hq`'s operations were ported to formulas, reviews kept adding guards and rewrites ahead of the tool, such as expanding `~/` in a harness entry before the harness CLI saw it, or refusing a state the tool would have handled. Each one took a choice from the tool, and each grew new cases in the next review.

A declared `~/work` can also reach the Node as the full path under the home folder. Either the tool stores it that way, or handspike writes it that way into a settings file, because some tools need the full path there. Capture writes the home folder followed by `/` as `~/` in every string value it records, so state compares across Nodes. The planner compares the declaration with that form as written, and the harness entry formula's check compares it with the full value it reads live. A `~/` declaration then passes the plan and fails the check, and a declaration written in full is planned as a change on every run.

## Decision

**The tool gets what is declared.** An operation hands a native tool's CLI the declared value as written: `~/` paths included, with no rewrite. Handspike adds no guard, rewrite, or refusal that takes a choice from the tool. What the tool does with the value is the tool's to decide. A guard of that kind is a product decision, made with its reasons, not a fix. A value that handspike writes into a file itself, such as a settings key, is not handed to a tool, and this record does not change how it is written.

**A path compares in one form.** The form is the one captured state is already kept in: in every string value, including each one inside a list or map, the Node's home folder followed by `/`, as its Agent reports it, is written as `~/`. Map keys are kept as written. To decide whether an item is settled, planning puts the declared value in that form and compares it with the captured state, and the formula's check puts both the declared value and the value it reads live in that form. A `~/` path and the same path written in full are then one value, so the plan and the formula's check agree. Nothing in the comparison rejects a value.

**A symbolic link stores its target literally.** A target declared with `~/` expands to an absolute path on the Node. The filesystem treats a literal `~/` in a stored link as a relative path through a folder named `~`. Capture therefore hashes the stored target before rewriting the home in the displayed text. Planning, the operation and drift compare that hash with the hash of the expanded target. This exception keeps a broken link distinguishable from the intended one.

Handspike does not learn how each tool rewrites what it stores. How to compare a value that a tool stores in some other way is decided when such a tool is found, and the option below of recording what the tool wrote is the first to weigh for it.

**A package range is a constraint on the operation.** The manager still receives the declared item name. The approved version is the intersection of the declaration and the manager’s offer. Passing a comparison expression through unchanged could install an unsupported version. The Agent therefore passes the checked version explicitly to apt-get or mise. Homebrew receives the named channel. A short mise selector stays in the file when it resolves safely to the selected release, otherwise the file names the exact release. The recorded declaration retains the range. Native selectors outside the comparison grammar retain their native meaning.

## Considered options

- **Recording what the tool wrote.** After an apply, the Agent would record the declaration it applied with what the tool stored, and later runs would compare against that. It covers any rewrite, but no tool has been seen to rewrite a value other than a path. It can be added for one tool if one does.
- **Normalizing each tool's rewrites in its provider.** Handspike would have to know and maintain every tool's rules.
- **Comparing presence only.** A changed value, in the declaration or on the Node, would never be seen.

## Consequences

- The display form applies to every string, because capture cannot tell which strings are paths. A declared string that changes only between the full home path and its `~/` form, such as `/home/user/work` to `~/work`, is not a change, and the Node keeps the text it has.
- A settings value that handspike writes in full, because the tool needs the full path, counts as settled when another writer has put its `~/` form in the file, since capture records both as `~/`. Handspike does not then rewrite it in full, and a tool that cannot read `~/` keeps the value it was given.
- Two spellings of one path that differ only in case, in Unicode form, or through a link are two values, as they are under [ADR-0034](0034-an-executor-checks-every-path-as-text.md). A tool that stores one of them in place of the declared one shows as a change on every run.

## Changelog

- 2026-12-12: Compare symbolic link targets by their stored text against the expanded declaration. The filesystem does not expand `~` inside a link.
- 2026-12-15: Constrain package targets before installation to enforce the declared range.
