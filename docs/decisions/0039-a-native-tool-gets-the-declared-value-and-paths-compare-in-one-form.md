---
type: adr
title: "ADR-0039 - A native tool gets the declared value as written, and a path compares in one form"
description: "Handspike hands a native tool exactly what is declared, with no guard, rewrite, or refusal that takes a choice from the tool. To decide whether an item is settled, capture and planning pass a path through handspike's one path rule, with the Node's home as its Agent reports it, so a ~/ path and its full form are one value."
status: proposed
created: 2026-11-30
modified: 2026-11-30
---

# ADR-0039 - A native tool gets the declared value as written, and a path compares in one form

## Context

Handspike drives native tools rather than replacing them ([ADR-0017](0017-handspike-drives-native-tools.md)). While `hq`'s operations were ported to formulas, reviews kept adding guards and rewrites ahead of the tool, such as expanding `~/` in a harness entry before the harness CLI saw it, or refusing a state the tool would have handled. Each one took a choice from the tool, and each grew new cases in the next review.

A tool can also store a value differently from how it was declared. A harness stores a declared `~/work` as the full path under the home folder. The planner compared the declared text with what capture read, so such an entry showed as a change on every run, while the formula's check found it already held.

## Decision

**The tool gets what is declared.** An operation hands a native tool the declared value as written: `~/` paths included, with no rewrite. Handspike adds no guard, rewrite, or refusal that takes a choice from the tool. What the tool does with the value is the tool's to decide. A guard of that kind is a product decision, made with its reasons, not a fix.

**A path compares in one form.** To decide whether an item is settled, capture and planning pass each value that is a path through the same function: handspike's path rule ([ADR-0034](0034-an-executor-checks-every-path-as-text.md)), with the Node's home folder as its Agent reports it. A `~/` path and the same path written in full are then one value, so the plan and the formula's check agree. A path inside a larger value, such as one argument of a command, is compared as written.

Handspike does not teach itself how each tool rewrites what it stores. A tool that stores a value in some other way is a defect of that tool's provider, fixed there.

## Considered options

- **Recording what the tool wrote.** After an apply, the Agent would record the declaration it applied with what the tool stored, and later runs would compare against that. It covers any rewrite, but no tool has been seen to rewrite a value other than a path. It can be added for one tool if one does.
- **Normalizing each tool's rewrites in its provider.** Handspike would have to know and maintain every tool's rules.
- **Comparing presence only.** A changed value, in the declaration or on the Node, would never be seen.
