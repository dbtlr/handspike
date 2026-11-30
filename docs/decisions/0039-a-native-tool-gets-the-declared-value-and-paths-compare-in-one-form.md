---
type: adr
title: "ADR-0039 - A native tool gets the declared value as written, and a path compares in one form"
description: "Handspike hands a native tool exactly what is declared, with no guard, rewrite, or refusal that takes a choice from the tool. To decide whether an item is settled, capture, planning, and the formula's check expand a leading ~/ with the Node's home as its Agent reports it, so a ~/ path and its full form are one value."
status: proposed
created: 2026-11-30
modified: 2026-11-30
---

# ADR-0039 - A native tool gets the declared value as written, and a path compares in one form

## Context

Handspike drives native tools rather than replacing them ([ADR-0017](0017-handspike-drives-native-tools.md)). While `hq`'s operations were ported to formulas, reviews kept adding guards and rewrites ahead of the tool, such as expanding `~/` in a harness entry before the harness CLI saw it, or refusing a state the tool would have handled. Each one took a choice from the tool, and each grew new cases in the next review.

A declared `~/work` can also reach the Node as the full path under the home folder. Either the tool stores it that way, or handspike writes it that way into a settings file, because some tools need the full path there. The planner compared the declared text with what capture read, so such an item showed as a change on every run.

## Decision

**The tool gets what is declared.** An operation hands a native tool's CLI the declared value as written: `~/` paths included, with no rewrite. Handspike adds no guard, rewrite, or refusal that takes a choice from the tool. What the tool does with the value is the tool's to decide. A guard of that kind is a product decision, made with its reasons, not a fix. A value that handspike writes into a file itself, such as a settings key, is not handed to a tool, and this record does not change how it is written.

**A path compares in one form.** To decide whether an item is settled, capture, planning, and the formula's check pass each value through the same function. That function expands a leading `~/` with the Node's home folder as its Agent reports it, as handspike's path rule does for a `~/` path ([ADR-0034](0034-an-executor-checks-every-path-as-text.md)). It does so for a value that is a string, and for each string inside a list or map, the places where handspike's own settings write expands one. A `~/` path and the same path written in full are then one value, so the plan and the formula's check agree. A string that holds `~/` further in, such as one argument of a command, is compared as written. Nothing in the comparison rejects a value.

Handspike does not learn how each tool rewrites what it stores. A tool that is found to store a value in some other way is decided when it is found, and the option below of recording what the tool wrote is the first to weigh for it.

## Considered options

- **Recording what the tool wrote.** After an apply, the Agent would record the declaration it applied with what the tool stored, and later runs would compare against that. It covers any rewrite, but no tool has been seen to rewrite a value other than a path. It can be added for one tool if one does.
- **Normalizing each tool's rewrites in its provider.** Handspike would have to know and maintain every tool's rules.
- **Comparing presence only.** A changed value, in the declaration or on the Node, would never be seen.

## Consequences

- Two spellings of one path that differ only in case, in Unicode form, or through a link are two values, as they are under ADR-0034. A tool that stores one of them in place of the declared one shows as a change on every run.
