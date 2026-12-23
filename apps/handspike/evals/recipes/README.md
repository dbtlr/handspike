# Recipe skill evals

These evals check that an agent can write a Fleet configuration from the
`handspike-recipes` skill alone. Each folder under `scenarios/` holds a
`prompt.md`, which describes a fleet in plain words, and a `reference/`
checkout that meets it. `mac-pilot` is the recipe of
[the Mac pilot](../../../../docs/mac-pilot.md).

Run an eval after a change to the skill or to the recipe format.

1. Build the CLI with `bun run build` in `apps/handspike`.
2. Make an empty folder with a `.git` folder in it, so that it is a
   repository root, and install the skill there with
   `apps/handspike/dist/handspike skills install --project -C <folder>`.
3. Give an agent the scenario's prompt, with that folder as its working
   directory. Tell it to read only the installed skill and to stay inside
   the folder.
4. Grade the result from the repository root with
   `bun apps/handspike/evals/recipes/grade.ts <scenario> <folder>`.

The grader composes both checkouts as the Hub does and compares what each
Node gets. Scopes, tags and declaration names may differ, and so may the form:
additions on a use, a named recipe and a repeat agree when they place the same
targets with the same prerequisites. It prints each candidate step so you can
read its Bash, which it does not compare. For a procedure's step it prints the
check and the apply, and only whether the step has a `down`: read a down's Bash
in the candidate's file. It exits 1 when it finds a problem.

- **Whole declarations.** Host fields, grants, packages, jobs, keys, files and
  links are compared field by field.
- **Script steps** are compared by state, whether they have a `down`, account,
  network verification, facts, exact passwordless sudo commands and arguments,
  inputs and time limits. An input is text, or comes from another step through
  an output or a reference. The value a reference passes is compared too. The
  value of an output is known only in a run, so read the Bash that writes it.
- **Prerequisites.** For each step, file, link, key and job, the grader
  compares everything that must succeed first. A plain path where a reference
  belongs is a difference, and so is a wait the prompt does not ask for.
- **Procedures** are compared stage by stage, in order: the Nodes each stage
  selects, and each of its steps on each Node. A step is compared as a script step
  is, and by whether it has a check, so a checked step written as an action is a
  difference. What a failed step does is compared as it comes out, whether
  `onFailure` says it or the downs decide it. The procedure's name and its
  inputs are compared too, because the operator types them, so a prompt gives
  both. Stage and step names are the writer's.
- **Rollout stages** are compared by what each lists on each Node, and by what a
  use lists. A use holds a part it gains later, so listing its parts singly is a
  difference, and a use where the reference has a single entry is not. The use's
  name is the writer's.
- **Reuse.** A scenario whose prompt asks to write something once holds a
  `reuse.json`. The same script steps must then share one text as in the
  reference, whether through a repeat or a named recipe.
  `folder` names a folder the candidate must write only once.

`compare.test.ts` keeps each reference checkout valid as the recipe format
changes, and holds candidates the grader must refuse.

## Extend the grader with the format

A change that adds a field or a kind of declaration to the recipe format also
extends the grader, or an eval passes when the agent leaves the field out. A
new script step field fails the type check in `compare.ts`, a new field of a
procedure, a stage or its steps fails it in `procedures.ts`, and a new top-level
part of the composed configuration fails it in `effective.ts`. No check sees a
new kind of placement inside `nativePlacements`, which says what a declaration
waits for: add it to `requiresOf` in `effective.ts`. Compare the field, or
say there why the writer is free to choose it. Add a candidate that leaves it
out to `compare.test.ts`.
