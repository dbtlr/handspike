# Review and apply a recipe change

Preview a recipe across the fleet, then apply one reviewed Node plan. For example, two groups select `zellij` on a Node. Dropping one group keeps the installation and shows the remaining reason. Dropping the last group proposes an uninstall only if this recipe already manages the item on that Node. No package changes during preview.

```sh
handspike plan --state ./hub --recipe homebrew
handspike apply --state ./hub --recipe homebrew --plan <id>
handspike history --state ./hub --recipe homebrew
```

Use the same commands and structured results over operator MCP. A plan ID identifies one installation and one ordered list of steps. Supplying it to apply authorizes exactly those steps while the Node stays connected. If the Node is away, applying its ID asks for the Node to match the workspace [when it returns](#nodes-that-are-away). The caller cannot submit a replacement list, account or program. A fresh plan replaces the previous pending plan for that installation. A task run does not. A consumed or superseded ID cannot run again. After convergence, another preview has no actions to apply, issues no ID and creates no apply attempt.

## Permission and scope

Start the Agent with `--inventory-as user --allow-apply` to opt in to changes as the selected local account. The existing explicit account switch works the same way. Without the additional flag no apply is sent or accepted. Planning requires the ordinary inventory opt-in. These are permissions for trusted tasks. The runtime cannot keep arbitrary TypeScript from writing during a read. Trust the Hub and workspace authors with the account's privileges. The example keeps inventory and planning read-only.

Plan and history accept an optional `--node` filter. A fleet preview covers configured targets plus previously managed installations of this recipe whose Nodes still exist but no longer match. For withdrawn installations the callbacks receive an empty `groups` map and the preview identifies withdrawal. The Hub stores the verified account and platform while any managed item remains. Block all planning and application for that installation if the Node definition disappears or either value changes, even if the Node still matches. Preserve the records until the original configuration and authority are restored. Missing or invalid workspace, recipe or inputs cannot authorize removal. Keep prior state. Missing permission, an incomplete installation listing or a failed read yields no applicable plan for that Node. An inventory-only Node can show preview steps and a reason why apply is disabled, without a plan ID. A failed or refused apply is not retried.

For a Node losing selections, `plan --recipe homebrew --node node-a --hand-back --state ./hub` explicitly asks to relinquish the items that would otherwise be removed on that Node. Review and apply that plan in the usual way. This changes the management record only for those items and leaves them installed. It cannot override a remaining selection. Handback requires `--node`.

To withdraw, keep the recipe entry and module. For example, with `"on": {"tagsAny": ["dev"]}`, remove the last matching tag from the Node. When no Node carries that tag the recipe has no current targets. Omitting `on` selects every Node. Deleting the module or breaking its configuration never means uninstall.

## Nodes that are away

The Hub cannot run a recipe, so it cannot list the steps of a disconnected Node. `plan` gives such a Node an entry with a plan ID, no steps and a reason that says so. The checks that the Hub can make still apply. A changed account or platform or a missing Node definition gives no ID.

Applying that ID, or a reviewed ID whose Node has since disconnected, saves an attempt that is [owed](owed.md). When the Node returns, the Hub plans there with the current workspace and carries out that plan, including removals that were not in an earlier preview. With `--hand-back` it only releases items. An ID without steps stands for the workspace, so later edits do not invalidate it. If the Node is back before the apply, it does the same at once. A reviewed ID that waits for a busy Hub keeps its exact steps and its `stale` check for as long as the Node stays connected. While the workspace is invalid or the recipe does not build, that ID stays owed and the check follows the repair. A change that the Hub can read, such as an edited input or a removed Node, ends it as `stale`. A Hub restart ends every connection, so after one the Node counts as having been away. The attempt records the steps of the plan it carried out.

The Hub plans and applies in two exchanges, and saves the steps between them. If the workspace changed while the Node planned, the Hub sends nothing and plans again with the current one. If the Node changed between the two exchanges, the Hub plans once more. A second change on the Node ends the attempt [early](owed.md#when-work-ends-early), as `stale` if no step was sent before. A changed workspace does not count towards that.

## Recipe interface

Keep the default [inventory](inventory.md) export. A module may also export `changes` using `defineChanges` from `@handspike/api/recipe.js`. The Hub bundles without evaluating the module. For plan and apply, the Node validates every configured group input and prior item state with the recipe's Zod schemas. This includes inputs outside the Node’s selection, even on withdrawn installations. Only matching groups reach the callbacks as `groups`. A malformed group blocks planning for every Node using that recipe. Editing any group input invalidates every pending plan with steps for that recipe. Inventory alone still sends only matching groups. The following types describe the two callbacks. `I` is a validated group, `S` a state schema and `Json` a JSON value. A verified result returns the JSON input to that schema. The `managed` map contains its parsed output. Each key is a unique nonempty string in this installation. Only public evidence belongs in these values.

```ts
type Step = {
  key: string
  action: string | null
  reason: string
  before: Json
  proposed?: Json
}
type Result<S extends z.ZodType> =
  | { outcome: 'verified', after: Json, state: z.input<S> | null }
  | { outcome: 'failed' | 'uncertain', reason: string }
type Context<I, S extends z.ZodType> = {
  groups: Record<string, I>
  managed: Record<string, z.output<S>>
  handBack: boolean
}
type Changes<I, S extends z.ZodType> = {
  plan(context: Context<I, S>): Promise<Step[] | { blocked: string, steps?: Step[] }>
  apply(step: Step, context: Context<I, S>): Promise<Result<S>>
}
```

Supply `input` and `state` schemas alongside the callbacks. The recipe chooses action names, order, selection explanations, public before and after values, and state. Action names and reasons must be nonempty. Step explanations are bounded by the message limit. Blocked, failed and uncertain diagnostics are limited to 512 characters. A null action explains an unchanged item and never calls apply. A verified result replaces just that key's state. Null state releases it. Failure and uncertainty retain the previous state. The helper converts returned state to JSON, omitting unset optional object properties, then validates that exact JSON against the state schema. The Hub saves the validated JSON input. A preview that would otherwise receive an ID but cannot fit in an apply request shows its steps and a reason without issuing an ID. The core has no package verbs or package types.

A step may carry a `proposed` value, the public state that the step is meant to leave, such as a version. Set it when the outcome depends on more than the action and the item, so that the reviewer sees it and a changed outcome makes the plan stale.

The planner returns a short public `blocked` reason for an incomplete listing or missing manager. When it knows what the native tool would do but must not let it happen, it adds those `steps` to the reason. The preview then shows the steps with the reason and never gets a plan ID, whatever the Agent permits. An owed apply that meets a blocked plan ends as `refused` with the reason and records none of its steps. A recipe must honor `handBack` by offering only releases of items that would otherwise be removed. Leave selected items alone and defer installations and adoptions to a normal plan. A release must not change anything on the machine.

The task helper runs the same planner again on the Node before applying. The helper compares every step in order, including null actions, on every field by JSON value. Recipe authors keep timestamps and other volatile values out of these fields. A difference refuses the entire plan as stale before any action. Apply non-null steps in reviewed order. Verify each result, stop on failure or uncertainty, and leave subsequent steps unattempted. The recipe must recheck the item's precondition before a native change. Use `failed` when the intended effect verifiably did not occur and `uncertain` when the outcome cannot be established. A thrown error or invalid step result becomes uncertain. Retain earlier verified results. Keep raw errors, native output, credentials and configuration out of public results.

## Hub record

Serialize planning, application, [task runs](tasks.md) and inventory refresh on one Hub. An apply waits for its turn. Its checks use the state at that moment. Read-only history and cached inventory remain available. Before dispatching apply, re-resolve the recipe, selection, withdrawal status, local authority and revision for the saved Node. For a plan with steps, reject a changed target, code, inputs or managed baseline. Bind the task and reply to the Node, command ID and revision. Accept a reply on a later connection only as the answer to the Hub’s request for that command. Bound each invocation and message. Never substitute cached evidence for a fresh check.

Keep a private durable journal per recipe in Hub state. Plan returns `{ recipe: string, entries: Preview[] }`. Apply returns the same `Attempt` that history records. History returns `{ recipe: string, entries: (Preview | Attempt | Run | Unstarted)[] }` in the order they were recorded or started. [Tasks](tasks.md#runs-and-history) define the last two. A malformed, unknown or already spent ID is a request error.

```ts
type Preview = {
  kind: 'plan'
  node: string
  at: string
  account: string
  revision: string | null
  withdrawal: boolean
  handBack: boolean
  planId: string | null
  steps: Step[]
  reason?: string
}
type Attempt = {
  kind: 'apply'
  node: string
  planId: string
  at: string
  finishedAt: string | null
  outcome: 'owed' | 'verified' | 'unchanged' | 'partial' | 'failed' | 'uncertain'
    | 'stale' | 'refused' | 'cancelled'
  reason?: string
  steps: (Step & {
    outcome: 'verified' | 'failed' | 'uncertain' | 'unattempted'
    after?: Json
    reasonForOutcome?: string
  })[]
}
```

A Node without a definition uses its saved account and a null revision. `finishedAt` is null while the attempt is owed. Each attempt repeats the actions and before values of the plan it carried out. Only verified steps have after values. Mark null actions and steps skipped after a stop as unattempted. A known failure following verified steps gives a partial attempt. An uncertain step makes the attempt uncertain. A lost reply leaves it [owed](owed.md#interrupted-work). A stale plan or permission refusal runs no steps. An attempt that sent no action because its new plan had none is unchanged. A step whose item the new plan omits after a lost result stays in the attempt as uncertain. The plan ID links the attempt to its preview.

A preview returns an entry per Node with its name, account, revision, withdrawal and handback flags, UTC time, steps and a plan ID when actionable, or a reason it could not be planned. History returns dated previews and apply attempts with the same step identities, reported outcomes and verified after values. Use history to distinguish adoption, actual changes, handback and local drift. Record the owed attempt and consume the plan before dispatch. A step already sent keeps running if the connection drops. Never claim an action occurred on the strength of a later observation alone. Commit validated results and the corresponding management state together. Preserve any earlier verified steps reported in a partial batch. After a lost result only a new plan on the Node decides what is left, never the old list of steps.

## Homebrew policy in the example

Compare the union of previously managed keys and selected keys with a complete native listing. Identify each by kind and full name. Validate names before invoking Homebrew. Explain present selection from current groups. Preserve sources as of the last verified action and whether an item was adopted. Null actions do not rewrite the record. A selected existing item is adopted in place on approval. A missing selected item is installed, including one missing through local drift. If an item reviewed for installation is already present when its step runs, verify its presence without running another install command. This can happen when an earlier step brings in a dependency. History preserves the reviewed `install` action. The public `after` value records that no install command ran for this step. A newly managed item in that case is adopted.

Select packages by the canonical name in the definition, including the tap for third-party packages. Use the names from `brew tap` for taps. If installation succeeds but the requested name cannot be verified, report uncertainty and ask the operator to check for an alias. Explain a locally changed version without upgrading or attributing the change. Keep an item while any group selects it. Never claim unrelated local installations or remove dependencies just because they appeared in inventory.

The last lost selection proposes uninstall even for an adopted item. If already absent, acknowledge that observation and retire the record without claiming an uninstall. Handback releases management without an uninstall. Verify presence or complete absence by kind and name after a change. A remaining version, refused command or unavailable verification cannot count as a verified removal. Keep failed work visible on the next plan. A refusal can hold later steps until the dependency, selection or management changes. Order taps before consumers for additions and after consumers for removals. When removing several formulae, check installed dependencies and order dependents first. Block the plan if the order cannot be established. A dependent that stays installed can still cause Homebrew to refuse removal. Do not force removal, request application data cleanup, upgrade installed items or bypass dependency checks.

## Debian and Ubuntu policy in the example

The `apt` recipe previews changes on the [releases that its inventory supports](inventory.md#debian-and-ubuntu-packages). It cannot change a package yet. Every preview with something to do is blocked, so no preview gets a plan ID from a connected Node. An apply for a Node that was away ends as `refused` when the Node returns.

A preview reads the local dpkg database and package lists as the opted-in account and asks apt to simulate one transaction for the whole declared list. It never refreshes the lists, takes no lock and writes nothing. The [age of the indexes](inventory.md#check-the-indexes) bounds what it can know.

### What each step means

There is one step per package that a group selects, that this recipe manages, or that apt would change. The key is the `name:architecture` of the inventory. `before` holds the architecture, status, hold and version now. `proposed` holds the architecture and version that apt would leave, or null for a removal. Steps for declared and managed packages come first.

| Action | Meaning |
| --- | --- |
| `adopt` | A selected package is already installed. Manage it as it is. |
| `install` | Install a missing selected package, or a new package that apt adds to the transaction. An added package stays unmanaged. |
| `upgrade` | Move an installed package to a newer version. A selected package that is not managed yet is adopted with it. |
| `uninstall` | Remove a managed package that no group selects any more, including an adopted one. |
| `release` | Such a package is already absent. Retire its record. |
| `hand-back` | Release such a package and leave it installed. Only with `--hand-back`. |
| `remove`, `downgrade`, `reinstall` | What apt would do to another package. These always stop the plan. |
| none | Nothing to do. The reason names a newer version that is held back. |

New packages come from dependencies and, when apt is set to install them, recommendations. They also come from a removal: when a third package needs one of two alternatives, removing one can install the other.

### Holds

A package on hold in dpkg never moves. Its step has no action, and the reason names the version it is held from. This also covers a selected package that is held but not installed, and a managed package that lost its last selection.

An upgrade that its publisher releases in phases is held the same way until apt offers it to this machine. Apt itself decides that. Naming a package to `apt-get install` overrides both kinds of hold, so the recipe leaves these packages out of its request. Another package can still need the phased version. Apt then includes it, and the preview shows the upgrade.

`apt-get upgrade` also keeps back an upgrade that needs a new package, such as a kernel. A preview shows that upgrade together with the new packages, because a reviewed plan may install them.

### Why a plan is stopped

The preview shows the transaction and a reason when apt would:

- upgrade, downgrade, reinstall or remove an installed package that no group selects
- remove a selected package
- change a package on hold
- remove a package that Debian marks as essential.

The preview gives a reason without a transaction when it lacks the evidence to compute one:

- dpkg reports a package with unfinished work. Any apt command would finish that package too.
- a required index is missing or cannot be read.
- a selected package that is not installed has no candidate in the indexes. The recipe checks for the exact name, because apt would take an unknown name as a pattern or a virtual package and choose another one.
- apt cannot satisfy the dependencies, or its report cannot be read in full or disagrees with the dpkg listing.

A plan that only adopts, releases or hands back needs no transaction. Handback reads nothing but the dpkg database, so it still works when the others cannot.

A simulation covers packages and versions. It does not show what package scripts and dpkg hooks do, such as a service that `needrestart` restarts. It also cannot promise that apt decides the same way later, so a simulation alone never authorizes a change.
