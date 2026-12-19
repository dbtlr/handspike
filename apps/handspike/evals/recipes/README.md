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
Node gets. Scopes, tags and declaration names may differ. Script steps are
compared by state, whether they have a `down`, account, network verification, facts, exact passwordless
sudo commands and arguments, number of outputs and step inputs, text inputs
and time limits. The grader prints each candidate step so you can read its
Bash. It exits 1 when the checkouts differ.

`compare.test.ts` keeps each reference checkout valid as the recipe format
changes.
