# Review and apply a recipe change

Preview a recipe across the fleet, then apply one reviewed Node plan. For example, two groups select `zellij` on a Node. Dropping one group keeps the installation and shows the remaining reason. Dropping the last group proposes an uninstall. No package changes during preview.

```sh
handspike plan --state ./hub --recipe homebrew
handspike apply --state ./hub --recipe homebrew --plan <id>
handspike history --state ./hub --recipe homebrew
```

Use the same commands and structured results over operator MCP. A plan ID identifies one installation and one ordered list of steps. Supplying it to apply authorizes exactly those steps. The caller cannot submit a replacement list, account or program. A fresh plan replaces the previous pending plan for that installation. A consumed or superseded ID cannot run again. A new plan after successful convergence has no pending actions.

## Permission and scope

Start the Agent with `--inventory-as user --allow-apply` to opt in to changes as the selected local account. The existing explicit account switch works the same way. Without the additional flag no apply is sent or accepted. Planning requires the ordinary inventory opt-in. These are permissions for trusted tasks. The runtime cannot keep arbitrary TypeScript from writing during a read. Trust the Hub and workspace authors with the account's privileges. The example keeps inventory and planning read-only.

Plan and history accept an optional `--node` filter. A plan covers configured targets plus previously managed installations of this recipe whose Nodes still exist but no longer match. Pass an empty group map to the latter and identify withdrawal in the preview. Never send cleanup to an absent Node definition or a different account or platform. Report these as blocked if still managed. Missing or invalid workspace, recipe or inputs cannot authorize removal. Keep prior state. A disconnected Node, missing permission, incomplete installation listing or failed read yields no applicable plan for that Node. No queued execution or automatic retry.

For a Node losing selections, `plan --recipe homebrew --node node-a --hand-back --state ./hub` explicitly asks to relinquish the items that would otherwise be removed on that Node. Review and apply that plan in the usual way. This changes the management record only for those items and leaves them installed. It cannot override a remaining selection. Remove a recipe's targeting while the recipe is still available to plan withdrawal. Deleting the module or breaking its configuration never means uninstall.

## Recipe interface

Keep the default [inventory](inventory.md) export. A module may also export `changes` using `defineChanges` from `@handspike/api/recipe.js`. The Hub bundles without evaluating the module. The Node validates every group and prior state with the recipe's Zod schemas. The following types describe the two callbacks. `I` is a validated group, `S` one recipe-owned item state, and `Json` a JSON value. Each key is a unique nonempty string in this installation. Only public evidence belongs in these values.

```ts
type Step = {
  key: string
  action: string | null
  reason: string
  before: Json
}
type Result<S> =
  | { outcome: 'verified', after: Json, state: S | null }
  | { outcome: 'failed' | 'uncertain', reason: string }
type Changes<I, S> = {
  plan(context: {
    groups: Record<string, I>
    managed: Record<string, S>
    handBack: boolean
  }): Promise<Step[]>
  apply(step: Step): Promise<Result<S>>
}
```

Supply `input` and `state` schemas alongside the callbacks. The recipe chooses action names, order, selection explanations, public before and after values, and state. A null action explains an unchanged item and never calls apply. A verified result replaces just that key's state. Null state releases it. Failure and uncertainty retain the previous state. The core has no package verbs or package types.

The task helper runs the same planner again on the Node before applying. Compare ordered steps including the observed before values, excluding volatile timestamps from the recipe's comparison data. A difference refuses the entire plan as stale before any action. Apply non-null steps in reviewed order. Verify each result, stop on failure or uncertainty, and leave subsequent steps unattempted. The recipe must recheck the item's precondition before a native change. A thrown error or invalid response is never proof of success. Keep raw errors, native output, credentials and configuration out of public results.

## Hub record

Serialize planning, application and inventory refresh on one Hub. Read-only history and cached inventory remain available. Before dispatching apply, re-resolve the recipe, selection, withdrawal status, local authority and revision for the saved Node. Reject a changed target, code, inputs or managed baseline. Bind the task and reply to the current authenticated connection, request ID and revision. Bound each invocation and message. Never substitute cached evidence for a fresh check.

Keep a private durable journal per recipe in Hub state. A preview returns an entry per Node with its name, account, revision, withdrawal and handback flags, UTC time, steps and a plan ID when actionable, or a reason it could not be planned. History returns dated previews and apply attempts with the same step identities, reported outcomes and verified after values. Use history to distinguish adoption, actual changes, handback and local drift. Record the pending attempt and consume the plan before dispatch. Loss of a reply or interruption leaves an uncertain attempt, even across restart. Never claim an action occurred on the strength of a later observation alone. Commit validated results and the corresponding management state together. Preserve any earlier verified steps reported in a partial batch. Unconfirmed work requires a fresh plan. No automatic replay.

## Homebrew policy in the example

Compare the union of previously managed keys and selected keys with a complete native listing. Identify each by kind and full name. Validate names before invoking Homebrew. Preserve selection sources and whether an item was adopted. A selected existing item is adopted in place on approval. A missing selected item is installed, including one missing through local drift. Explain a locally changed version without upgrading or attributing the change. Keep an item while any group selects it. Never claim unrelated local installations or remove dependencies just because they appeared in inventory.

The last lost selection proposes uninstall even for an adopted item. If already absent, acknowledge that observation and retire the record without claiming an uninstall. Handback releases management without an uninstall. Verify presence or complete absence by kind and name after a change. A remaining version, refused command or unavailable verification cannot count as a verified removal. Keep failed work visible on the next plan. Order taps before consumers for additions and after consumers for removals. Do not force removal, request application data cleanup, upgrade installed items or bypass dependency checks.
