# Review and apply a recipe change

Preview a recipe across the fleet, then apply one reviewed Node plan. For example, two groups select `zellij` on a Node. Dropping one group keeps the installation and shows the remaining reason. Dropping the last group proposes an uninstall only if this recipe already manages the item on that Node. No package changes during preview.

```sh
handspike plan --state ./hub --recipe homebrew
handspike apply --state ./hub --recipe homebrew --plan <id>
handspike history --state ./hub --recipe homebrew
```

Use the same commands and structured results over operator MCP. A plan ID identifies one installation and one ordered list of steps. Supplying it to apply authorizes exactly those steps while the Node stays connected. If the Node is away, applying its ID asks for the Node to match the workspace [when it returns](#nodes-that-are-away), unless the recipe requires [exact review](#exact-review). The caller cannot submit a replacement list, account or program. A fresh plan replaces the previous pending plan for that installation. A task run does not. A consumed or superseded ID cannot run again. After convergence, another preview has no actions to apply, issues no ID and creates no apply attempt.

## Permission and scope

Start the Agent with `--inventory-as user --allow-apply` to opt in to changes as the selected local account. The existing explicit account switch works the same way. Without the additional flag no apply is sent or accepted. Planning requires the ordinary inventory opt-in. These are permissions for trusted tasks. A change that needs root also needs an [approval on the Node](privileged.md), which trusts the Hub and the workspace authors with what the approved actions are applied to. The runtime cannot keep arbitrary TypeScript from writing during a read. Trust the Hub and workspace authors with the account's privileges. The example keeps inventory and planning read-only. The one exception is the private temporary folder that the apt recipe makes and removes for the [check of a dropped source](apt-sources.md#which-packages-need-a-source).

Plan and history accept an optional `--node` filter. A fleet preview covers configured targets plus previously managed installations of this recipe whose Nodes still exist but no longer match. For withdrawn installations the callbacks receive an empty `groups` map and the preview identifies withdrawal. The Hub stores the verified account and platform while any managed item remains. Block all planning and application for that installation if the Node definition disappears or either value changes, even if the Node still matches. Preserve the records until the original configuration and authority are restored. Missing or invalid workspace, recipe or inputs cannot authorize removal. Keep prior state. Missing permission, an incomplete installation listing or a failed read yields no applicable plan for that Node. An inventory-only Node can show preview steps and a reason why apply is disabled, without a plan ID. A failed or refused apply is not retried.

For a Node losing selections, `plan --recipe homebrew --node node-a --hand-back --state ./hub` explicitly asks to relinquish the items that would otherwise be removed on that Node. Review and apply that plan in the usual way. This changes the management record only for those items and leaves them installed. It cannot override a remaining selection. Handback requires `--node`.

To withdraw, keep the recipe entry and module. For example, with `"on": {"tagsAny": ["dev"]}`, remove the last matching tag from the Node. When no Node carries that tag the recipe has no current targets. Omitting `on` selects every Node. Deleting the module or breaking its configuration never means uninstall.

## Nodes that are away

This section describes the default. A recipe that requires [exact review](#exact-review) differs, and so does an apply with a [privileged action](privileged.md#how-a-privileged-change-runs), which runs only as reviewed.

The Hub cannot run a recipe, so it cannot list the steps of a disconnected Node. `plan` gives such a Node an entry with a plan ID, no steps and a reason that says so. The checks that the Hub can make still apply. A changed account or platform or a missing Node definition gives no ID.

Applying that ID, or a reviewed ID whose Node has since disconnected, saves an attempt that is [owed](owed.md). When the Node returns, the Hub plans there with the current workspace and carries out that plan, including removals that were not in an earlier preview. With `--hand-back` it only releases items. An ID without steps stands for the workspace, so later edits do not invalidate it. If the Node is back before the apply, it does the same at once. A reviewed ID that waits for a busy Hub keeps its exact steps and its `stale` check for as long as the Node stays connected. While the workspace is invalid or the recipe does not build, that ID stays owed and the check follows the repair. A change that the Hub can read, such as an edited input or a removed Node, ends it as `stale`. A Hub restart ends every connection, so after one the Node counts as having been away. The attempt records the steps of the plan it carried out.

The Hub plans and applies in two exchanges, and saves the steps between them. If the workspace changed while the Node planned, the Hub sends nothing and plans again with the current one. If the Node changed between the two exchanges, the Hub plans once more. A second change on the Node ends the attempt [early](owed.md#when-work-ends-early), as `stale` if no step was sent before. A changed workspace does not count towards that.

## Exact review

By default, an approval of work for an absent Node follows the workspace. A native tool that resolves dependencies can turn the same request into a different change by the time the Node returns. A recipe for such a tool supplies [`confirm`](#recipe-interface), and every change of that recipe then requires exact review. There is no workspace setting for it. The `apt` recipe requires it. The `homebrew` recipe does not.

With exact review a plan ID authorizes its own steps and nothing else, whether or not the Node or the Hub was away in between:

- **Before anything is sent**, any difference from the approval ends the attempt as `stale`, and nothing runs. The Hub compares the target, its withdrawal status, the code, every group input of the recipe, the account, the platform and the managed records. The Node compares the approved steps with a fresh plan. An edit to a group that does not select the Node counts too.
- **When the result of the apply is lost**, the Hub asks the Node which of the approved steps are done and what a plan proposes now. It records the steps that are done and never sends them again. It continues only if nothing else differs from the approval and what is left to do is exactly what is left of the approved steps. [Interrupted work](owed.md#interrupted-work) has the full order.
- **Without steps to review**, there is no authority. Once any Node has answered a plan with the current code of the recipe, the Hub knows that it requires exact review, and `plan` gives an absent Node no ID. Until then it gives an ID that cannot change anything: when the Node returns, its apply ends as `unchanged` if a plan there has no action, and otherwise as `refused`, also when the planner is blocked. A handback is no exception. Nothing can be removed before the Node returns either, because a removal needs a review too.

Exact review governs an attempt if the approved plan or the current code requires it, so an edit that adds or drops `confirm` while work is owed cannot widen an approval. That edit is itself a difference from the approval. An apply that was approved without exact review is not confirmed when the recipe gains it. It ends, and a step whose result was lost is `uncertain`.

An attempt that ends for one of these reasons has [`needsReview`](#hub-record), except as `unchanged`. Plan again and review the new steps. An invalid workspace, a recipe that does not build and a missing Node definition are not differences. The attempt stays owed, and the comparison follows the repair.

## Time limit

An apply has 30 minutes from the moment the Agent takes it on. The Agent then stops an apply that runs under the recipe account, and its result is `uncertain`.

A [privileged change](privileged.md#when-a-change-takes-too-long) has the same 30 minutes to start its native change, and 15 more to finish one that has started, because stopping a package tool halfway leaves broken packages. The Hub waits for that result. Until then it starts no other plan, refresh, run or apply. Nodes in the same pass still work side by side, and cached reads, `cancel` and pairing do not wait.

## Recipe interface

Keep the default [inventory](inventory.md) export. A module may also export `changes` using `defineChanges` from `@handspike/api/recipe.js`. The Hub bundles without evaluating the module. For plan and apply, the Node validates every configured group input and prior item state with the recipe's Zod schemas. This includes inputs outside the Node’s selection, even on withdrawn installations. Only matching groups reach the callbacks as `groups`. A malformed group blocks planning for every Node using that recipe. Editing any group input invalidates every pending plan with steps for that recipe. Inventory alone still sends only matching groups. The following types describe the callbacks. `confirm` is optional, and a recipe supplies either `apply` or `applyAll`. `I` is a validated group, `S` a state schema and `Json` a JSON value. A verified result returns the JSON input to that schema. The `managed` map contains its parsed output. Each key is a unique nonempty string in this installation. The key `__proto__` is refused, because validating a record drops it, and a plan with it fails. Only public evidence belongs in these values.

```ts
type Step = {
  key: string
  action: string | null
  reason: string
  before: Json
  proposed?: Json
  privileged?: true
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
  // One of these two.
  apply(step: Step, context: Context<I, S>): Promise<Result<S>>
  applyAll(steps: Step[], context: Context<I, S>, time: { startWithin: number }): Promise<
    | { kind: 'applied', results: (Result<S> & { key: string })[], reason?: string }
    | { kind: 'stale' | 'blocked', reason: string }
  >
  confirm?(steps: Step[], context: Context<I, S>): Promise<Confirmed<S>[]>
}
type Confirmed<S extends z.ZodType> = {
  key: string
  after: Json
  state: z.input<S> | null
}
```

Supply `input` and `state` schemas alongside the callbacks. The recipe chooses action names, order, selection explanations, public before, proposed and after values, and state. Action names and reasons must be nonempty. Step explanations are bounded by the message limit. Blocked, failed and uncertain diagnostics are limited to 512 characters. A null action explains an unchanged item and never calls apply. A verified result replaces just that key's state. Null state releases it. Failure and uncertainty retain the previous state. The helper converts returned state to JSON, omitting unset optional object properties, then validates that exact JSON against the state schema. The Hub saves the validated JSON input. A preview that would otherwise receive an ID but cannot fit in an apply request shows its steps and a reason without issuing an ID. The core has no package verbs or package types.

Supply `applyAll` instead of `apply` when the native tool carries out several steps as one transaction. It gets every step that has an action, in reviewed order, once. It answers in one of three ways:

- `applied`, once the native change may have started, with exactly one result for each of those steps. The order does not matter. The Hub records them in reviewed order. Look at each item after the native tool and every program it started have ended, whatever the tool reported. A transaction can fail in the middle, so a step after a failed one can still be `verified`, and its state is saved. A step that the tool never reached is `failed`, because its effect did not occur. If something that is not one of the steps differs afterwards, or is broken, name it in `reason`, without claiming what caused it. The steps keep their results and states, and the attempt records the reason.
- `stale`, when the transaction itself would now differ from the reviewed steps. This counts as a stale plan. With exact review, or for a plan reviewed on this connection, the attempt ends as `stale` with `needsReview`. Other owed work [plans once more](#nodes-that-are-away).
- `blocked`, when something else prevents the transaction, such as another program that holds the tool’s lock. This includes a transaction that is as reviewed but could have an effect that no plan can show. The attempt ends as `refused`.

`stale` and `blocked` promise that this call changed no item. Never return them once the native change may have started. If the attempt has earlier or lost results, or was withdrawn, the rules for [work that ends early](owed.md#when-work-ends-early) and for [withdrawn work](owed.md#withdraw-owed-work) decide its outcome instead. Every `reason` is public and limited to 512 characters. A thrown error, a missing or repeated key or another invalid answer makes every step `uncertain`. `startWithin` is the number of milliseconds left in which the native change may [start](#time-limit). Do not start it later. Preparation, such as a download or waiting for a lock, counts.

A step may carry a `proposed` value, the public state that the step is meant to leave, such as a version. Set it when the outcome depends on more than the action and the item, so that the reviewer sees it and a changed outcome makes the plan stale.

A step whose action needs root carries `privileged: true`. The mark is part of the review. An apply with a marked action runs as a whole through the [root helper](privileged.md), and only if the Node approved this exact bundle and every action in the apply, marked or not. Without that approval the preview shows the steps with the reason and no plan ID, and an apply that sent nothing ends as `refused`. A step with a null action cannot carry the mark, and a plan with such a step fails. Never call sudo from a recipe, and never let a program that outlives the step inherit the output of the recipe. The result waits until that output is closed.

Supplying `confirm` requires [exact review](#exact-review) for every change of the recipe. After a lost result it receives the approved steps with an action whose result is unknown, and returns those whose intended effect the Node shows now, each with the `after` and `state` that a verified result would carry. Leave out a step when the effect is absent, partial or not observable, such as an adoption, which changes nothing on the machine. The planner then decides whether it is still to do. `confirm` only reads. It establishes a state, never who caused it. The helper calls it before the planner in the same invocation, and the planner sees the confirmed state in `managed`. A thrown error, a key that was not asked for or an invalid state fails the invocation, and nothing is recorded as done. If the code changed since the review, the current `confirm` answers, and a recipe that no longer has one confirms nothing.

The planner returns a short public `blocked` reason for an incomplete listing or missing manager. When it knows what the native tool would do but must not let it happen, it adds those `steps` to the reason. The preview then shows the steps with the reason and never gets a plan ID, whatever the Agent permits. An owed apply that meets a blocked plan [ends early](owed.md#when-work-ends-early) with the reason and records none of the blocked steps. A recipe must honor `handBack` by offering only releases of items that would otherwise be removed. Leave selected items alone and defer installations and adoptions to a normal plan. A release must not change anything on the machine.

The task helper runs the same planner again on the Node before applying. The helper compares every step in order, including null actions, on every field by JSON value. Recipe authors keep timestamps and other volatile values out of these fields. A difference refuses the entire plan as stale before any action. With `apply`, non-null steps run in reviewed order, and a failure or uncertainty leaves subsequent steps unattempted. With `applyAll` they run together. Verify each result. The recipe must recheck the item's precondition before a native change. Use `failed` when the intended effect verifiably did not occur and `uncertain` when the outcome cannot be established. A thrown error or invalid step result becomes uncertain. With `apply`, retain earlier verified results. With `applyAll`, it makes every step uncertain. Keep raw errors, native output, credentials and configuration out of public results.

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
  exact?: true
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
  needsReview?: true
  steps: (Step & {
    outcome: 'verified' | 'failed' | 'uncertain' | 'unattempted'
    after?: Json
    attribution?: 'unconfirmed'
    reasonForOutcome?: string
  })[]
}
```

A Node without a definition uses its saved account and a null revision. `finishedAt` is null while the attempt is owed. Three optional fields tell a reader what a plan or an attempt establishes, without reading its reasons. They apply to every recipe, except `exact`:

- `exact` on a plan: the Hub knows that the current code of the recipe requires [exact review](#exact-review), from this Node’s answer or an earlier one of any Node.
- `attribution: 'unconfirmed'` on a `verified` step: its result was lost, and the state was established by looking at the Node afterwards. The step says what is there, not that this attempt caused it.
- `needsReview` on an attempt that ended: the approval does not cover what is left, because the workspace, the recipe or the Node changed since the review, because nothing was reviewed and the new plan has a privileged action, or because the recipe requires exact review and nothing was reviewed. It is set with every `stale` outcome. An attempt that already acted has the outcome of its actions, such as `verified` or `uncertain`, with `needsReview` beside it. A reviewed attempt that ended only for another reason, such as a missing permission, a blocked planner or a failed action, does not have it.

Each attempt repeats the actions, before values and proposed values of the plan it carried out. With exact review these are always the approved steps. Only verified steps have after values. Mark null actions and steps skipped after a stop as unattempted. A known failure beside verified steps gives a partial attempt. So does a transaction that verified every step but gave a `reason`. An uncertain or failed step decides the outcome as usual, and the reason stays beside it. A withdrawn attempt [stays `cancelled`](owed.md#withdraw-owed-work). Its reason then holds the withdrawal, followed by the reason of the transaction, cut at 512 characters. An uncertain step makes the attempt uncertain. A lost reply leaves it [owed](owed.md#interrupted-work). A stale plan or permission refusal runs no steps. An attempt that sent no action because its new plan had none is unchanged. A step whose item the new plan omits after a lost result stays in the attempt as uncertain. So does one that needs nothing there [after an edit](owed.md#interrupted-work). The plan ID links the attempt to its preview.

A preview returns an entry per Node with its name, account, revision, withdrawal and handback flags, UTC time, steps and a plan ID when actionable, or a reason it could not be planned. History returns dated previews and apply attempts with the same step identities, reported outcomes and verified after values. Use history to distinguish adoption, actual changes, handback and local drift. Record the owed attempt and consume the plan before dispatch. A step already sent keeps running if the connection drops. Never claim an action occurred on the strength of a later observation alone. Commit validated results and the corresponding management state together. Preserve any earlier verified steps reported in a partial batch. After a lost result only a new plan on the Node decides what is left, never the old list of steps alone. With [exact review](#exact-review) both must agree.

## Homebrew policy in the example

Compare the union of previously managed keys and selected keys with a complete native listing. Identify each by kind and full name. Validate names before invoking Homebrew. Explain present selection from current groups. Preserve sources as of the last verified action and whether an item was adopted. Null actions do not rewrite the record. A selected existing item is adopted in place on approval. A missing selected item is installed, including one missing through local drift. If an item reviewed for installation is already present when its step runs, verify its presence without running another install command. This can happen when an earlier step brings in a dependency. History preserves the reviewed `install` action. The public `after` value records that no install command ran for this step. A newly managed item in that case is adopted.

Select packages by the canonical name in the definition, including the tap for third-party packages. Use the names from `brew tap` for taps. If installation succeeds but the requested name cannot be verified, report uncertainty and ask the operator to check for an alias. Explain a locally changed version without upgrading or attributing the change. Keep an item while any group selects it. Never claim unrelated local installations or remove dependencies just because they appeared in inventory.

The last lost selection proposes uninstall even for an adopted item. If already absent, acknowledge that observation and retire the record without claiming an uninstall. Handback releases management without an uninstall. Verify presence or complete absence by kind and name after a change. A remaining version, refused command or unavailable verification cannot count as a verified removal. Keep failed work visible on the next plan. A refusal can hold later steps until the dependency, selection or management changes. Order taps before consumers for additions and after consumers for removals. When removing several formulae, check installed dependencies and order dependents first. Block the plan if the order cannot be established. A dependent that stays installed can still cause Homebrew to refuse removal. Do not force removal, request application data cleanup, upgrade installed items or bypass dependency checks.

## Debian and Ubuntu policy in the example

The `apt` recipe previews and applies changes on the [releases that its inventory supports](inventory.md#debian-and-ubuntu-packages). It can adopt, install, upgrade, uninstall, release and hand back packages. The recipe requires [exact review](#exact-review), so a Node that is away gets no ID once the Hub knows that. Its task [`update`](tasks.md#apt-policy-in-the-example) upgrades managed packages without a review, on a Node whose root approved that task.

Adding a source, rotating keys, retiring a source, installing, upgrading and uninstalling need root. Every such step is a [privileged step](privileged.md), so the Node must approve this exact bundle first. `adopt`, `release` and `hand-back` change only what Handspike manages. An apply with nothing else runs under the recipe account and needs no approval. Beside a privileged step the whole apply runs as root, so approve the actions `install`, `upgrade`, `uninstall`, `adopt` and `release`. A plan with `--hand-back` never needs root.

To add a repository or rotate its signing keys, [review the source first](apt-sources.md). Approve the additional action `source` on Nodes where the recipe may manage repositories. To stop using a repository, [retire its source](apt-sources.md#replace-or-retire-a-source), which needs the action `retire`. A plan with a `source` step, a `retire` step or the `release` of a source contains no other step.

A package preview reads the local dpkg database and package lists as the opted-in account and asks apt to simulate one transaction for the whole declared list. It never refreshes the lists, takes no lock and writes nothing. The one exception is the [check of a dropped source](apt-sources.md#which-packages-need-a-source), which makes a private folder of links in the temporary folder of the account and removes it. The [age of the indexes](inventory.md#check-the-indexes) bounds what it can know.

### From the first plan to a handback

This example manages `curl`, which is already installed, and `jq`, which is not, on the Node `node-a`.

1. [Prepare the Node](privileged.md#prepare-a-node) and [approve the bundle](privileged.md#approve-a-bundle) with the five package actions above. This example uses only existing repositories.
2. Select the packages in `fleet.json`, for example `"base": { "input": { "packages": ["curl", "jq"] } }`.
3. Preview, and review every step: the action, the version before, the proposed version and the reason.

   ```sh
   handspike plan --state ./hub --recipe apt --node node-a
   ```

   Here the plan adopts `curl` and installs `jq` with the libraries that it needs. If `curl` has a newer version, its step is `upgrade` instead. An upgrade that needs a new library shows both, and one approval covers them.

4. Apply the plan with its ID, and read the outcome of each step.

   ```sh
   handspike apply --state ./hub --recipe apt --plan <id>
   handspike history --state ./hub --recipe apt --node node-a
   ```

5. Preview again. Every step now has a null action, and there is no plan ID.
6. To uninstall `jq`, remove it from every group that selects it, preview and apply. As long as one group selects a package, it stays.
7. To keep a package but stop managing it, [hand it back](#release-without-an-uninstall) instead.

Over operator MCP, call the tools `plan`, `apply` and `history` of `handspike mcp` with the same names as the options: `state`, `recipe`, `node`, `plan` and `hand-back`. The results are the same.

If an attempt ends with `needsReview`, preview again and review the new steps. If it ends as `uncertain`, check the package on the Node with `dpkg --list` before you apply another plan.

### What each step means

A package plan has one step per package that a group selects, that this recipe manages, or that apt would change. The key is the `name:architecture` of the inventory. `before` holds the architecture, status, hold and version now. `proposed` holds the architecture and version that apt would leave, or null for a removal. The reason names the groups that select the package. For any other package it says that the last selection was lost, that the package is [from the same source](#packages-from-the-same-source) as one that this plan upgrades, or that apt adds or changes the package for this plan. It also says when a step brings a package under management. Steps for selected and managed packages come first.

| Action | Meaning |
| --- | --- |
| `source` | [Add a source, correct it before its first successful verification, change its keys or retry its refresh](apt-sources.md) in a separate plan. |
| `retire` | [Remove a source](apt-sources.md#replace-or-retire-a-source) that no group declares and no package needs, in a separate plan. |
| `adopt` | A selected package is already installed. Manage it as it is. |
| `install` | Install a missing selected package, or a new package that apt adds to the transaction. An added package stays unmanaged, and an old record of it is retired. |
| `upgrade` | Move an installed package to a newer version. A selected package that is not managed yet is adopted with it. |
| `uninstall` | [Remove](#what-an-uninstall-leaves) a managed package that no group selects any more, including an adopted one. |
| `release` | Such a package is already absent. Retire its record. A source that no group declares and that is [gone from the Node](apt-sources.md#recover-from-an-interrupted-retirement) gets the same step, in a plan of its own. |
| `hand-back` | Release such a package and leave it installed. Only with `--hand-back`. |
| `remove`, `downgrade`, `reinstall` | What apt would do beyond the request, to any package. These always stop the plan. |
| none | Nothing to do, or a hold prevents it. The reason says which, and names a newer version that waits. |

Versions compare in Debian order, so `1:1.0` is newer than `9.0`. New packages come from dependencies and, when apt is set to install them, recommendations. They also come from a removal: when a third package needs one of two alternatives, removing one can install the other.

### How a change runs

All steps that change a package are one apt transaction. The recipe names each selected package among them, with its architecture and reviewed version, and each package to uninstall. Apt chooses the rest, so the recipe checks the choice before dpkg starts:

1. Apt takes dpkg’s frontend lock, reads the installed packages and works out the transaction. From here on no other apt or dpkg command can change a package.
2. Before apt runs dpkg or any script of a package, it passes its final list to the recipe through `DPkg::Pre-Install-Pkgs` and waits.
3. The recipe compares every entry with the reviewed steps: package, installed version, new version, architecture and direction. The list must hold every reviewed change and nothing else, so a package to adopt or release must not be in it. It also reads the dpkg database again. An unfinished package or one that waits for a trigger, a new hold, or an item with an action that is no longer as reviewed is a difference too, because the list does not show them all.
4. The recipe looks for installed packages that dpkg could remove by itself, without telling apt. dpkg can do that once no path of a package belongs to it alone, apart from the root folder. So the recipe reads the paths of every installed package and of every archive in this transaction. A transaction that only uninstalls has no archive, and dpkg removes nothing by itself then, so the recipe skips this step. It judges the state after the transaction: a package in it by the paths of its new archive, and any other by its installed paths. A package to uninstall still counts as an owner of its paths, because dpkg can unpack an archive before it removes that package. The same package of another architecture does not count as another owner, and a package without any path is not affected. If a package would have no path of its own left, the recipe refuses the transaction, also when a group selects that package or it is on hold. It refuses even where dpkg would keep the package, for example because another package needs it.
5. Only when all of it agrees does apt continue. If the recipe finds a difference, stops, or does not answer, apt ends without running dpkg.

The check comes before every other `DPkg::Pre-Install-Pkgs` hook of the Node. Those still run after it. The Node’s own `DPkg::Pre-Invoke` hooks run before it, so they also run for a change that is then refused.

If dpkg did not start, this transaction changed no package. Apt may have downloaded packages to its cache. The reason says what happened:

| What happened | Outcome |
| --- | --- |
| The check found a difference in step 3. The reason names what apt would have done. | `stale` with `needsReview` |
| Apt itself refused a package that is now on hold, one to uninstall that it now protects, a version that is gone, or dependencies that can no longer be met. | `stale` with `needsReview` |
| Apt had nothing left to do, because another tool made the change first. | `stale` with `needsReview` |
| Dpkg could remove a package by itself, as in step 4. The reason names it. A new plan cannot show this, so see [what to do](#a-package-that-dpkg-could-remove). | `refused` |
| The paths of an archive or of the installed packages cannot be read. | `refused` |
| Another package tool holds a lock, an earlier dpkg command was interrupted, or a download failed. | `refused` |
| Apt ended without asking for the check and the packages are unchanged, for example because the Node’s apt configuration only simulates or downloads. | `refused` |

The recipe waits one minute for a lock that another package tool holds. If the lock is still held, the reason says that another package tool is working. Plan again when it has finished. After an interrupted dpkg command the Node needs a repair by hand. The recipe never runs `dpkg --configure -a` or any other repair.

If the check allowed the transaction, the recipe waits until apt and every dpkg process it started have ended. Then it reads the dpkg database and reports each package by itself. A package is `verified` when it is `installed` with exactly the reviewed version and architecture. An uninstalled package is `verified` when dpkg no longer lists it or lists only its configuration files. A package is `failed` when it is as before or unfinished, and the reason says which. A failed uninstall keeps its record, so the next plan proposes it again. If the database cannot be read, or it cannot be established that dpkg has ended, every step is `uncertain`. One failing package script therefore gives a `partial` attempt with the other packages verified. The recipe also compares every other package with the listing that it read under the lock. If one has another state or version now, for example because its trigger failed, the attempt cannot be `verified`. Its reason names that package, but not the cause: apt has released the lock by then, so another package tool may have changed it. An unfinished package blocks the next plan until it is repaired.

A package that you repair by hand, or whose result was `uncertain`, can be installed without being managed. Its next step is then `adopt`.

Selected packages come under management with their result: a newly installed one as installed by Handspike, and an upgraded one that was not managed as adopted. A package that apt adds stays unmanaged.

Adoptions and releases in the same apply count only with the transaction. If it is refused, or changes none of its packages, no record changes and these steps are `unattempted` or `failed`. If it changed at least one, each of them is `verified` when its own package is still as it was reviewed, and `failed` otherwise.

An apply with only such steps starts no apt transaction and waits for no lock. The Node still plans again first, as for every apply, so a missing index or unfinished work of dpkg ends it as `refused`, and a package that changed since the review ends it as `stale`. With `--hand-back` that plan reads only the dpkg database.

Adopting does not touch the mark that apt keeps for automatically installed packages. If an adopted package has that mark and nothing needs it, `apt autoremove` or a tool that calls it can still remove it, and the next plan would install it again. To prevent this, run `apt-mark manual <package>` on the Node.

### What an uninstall leaves

- **Configuration files stay**, also on a Node whose apt purges by default. To delete them, run `apt-get purge <package>` on the Node afterwards.
- **Dependencies stay.** The recipe never cleans up packages that nothing needs any more. If the Node sets `APT::Get::AutomaticRemove`, apt would remove them in the same transaction. That stops every plan while there are any, except a handback, and also an uninstall that would leave some. Drop that setting on the Node. Cleaning up by hand does not help such an uninstall, because its dependencies are needed until then.
- **A package that needs it stops the plan**, unless that package lost its last selection too. Then one plan uninstalls both. The reason names the packages, or says that apt cannot satisfy the changes together. Select the package again, [hand it back](#release-without-an-uninstall), or drop the ones that need it.
- **Another package can take its place.** When an installed package needs one of two alternatives, removing one installs the other. The review shows it, and it stays unmanaged.

### Release without an uninstall

To stop managing a package and keep it installed, drop it from every group and preview with `--hand-back`:

```sh
handspike plan --state ./hub --recipe apt --node node-a --hand-back
handspike apply --state ./hub --recipe apt --plan <id>
```

This releases every managed package of that Node that no group selects. It leaves source files and their management records alone, even when a source is awaiting refresh or no longer selected. A package that is handed back no longer keeps a [dropped source](apt-sources.md#what-the-plan-shows) in place. It reads only the dpkg database, so it also works while an index is missing or a package has unfinished work.

### A package that dpkg could remove

When a package takes over all files of another one, leave one of the two out of the selection:

- If the other one is managed, drop it from every group. The same apply then uninstalls it and installs the package that takes its files over.
- Otherwise, leave out the package that takes the files over, or the one that needs it as a dependency. If that one is managed, drop it, which uninstalls it or [hands it back](#release-without-an-uninstall), or keep it and hold its upgrade with `apt-mark hold`.
- If apt adds the package that takes the files over because an uninstall needs a replacement, select the uninstalled package again or [hand it back](#release-without-an-uninstall).

If no group selects the other package, this recipe does not manage it and no installed package needs it, you can also remove it by hand first. For such a package this is the only way when it has no path of its own already, because then any install or upgrade could remove it.

### What else happens on the Node

- **Package scripts and triggers run as root**, also triggers of other installed packages, such as an index of manual pages. They are not steps.
- **Services can restart.** A package’s own scripts can restart its services. `needrestart`, if installed, looks for services that still use a replaced library after every apt command. On Ubuntu 26.04 it restarts them by default, and on Debian 13 it only lists them when nobody is there to answer. The recipe leaves this setting of the Node as it is. To only list them on Ubuntu too, set `$nrconf{restart} = 'l';` in a `.conf` file in `/etc/needrestart/conf.d/`.
- **Nobody answers questions.** The recipe runs apt with the `noninteractive` debconf frontend. When a package ships a new version of a configuration file that was edited on the Node, the edited file stays and dpkg writes the new one beside it as `.dpkg-dist`.

### Packages from the same source

One source package often builds several packages that move together, such as `curl` and `libcurl4t64`. When a plan upgrades a selected package, apt can also upgrade installed packages of the same source that no group selects. The plan allows that and shows each one as an `upgrade` step. They stay unmanaged.

The source is the one that dpkg records for the installed package. A package on hold still stops the plan, and so does an unselected package of another source. An install or an uninstall of a selected package allows no such upgrade. To allow an upgrade that this rule stops, select the other package too.

### Holds

A hold in dpkg prevents `install`, `upgrade` and `uninstall`. Where one of them would be due, the step has no action and the reason says that the package is on hold. A selected package that is held and not installed needs no candidate. `adopt`, `release` and `hand-back` change nothing on the machine, so a hold does not prevent them.

An upgrade that its publisher releases in phases waits until apt offers it to this machine. Apt itself decides that, and the reason says that the upgrade is phased. If it is not managed, its step is `adopt` at its present version. Phasing is not a hold: when a selected package needs the phased version of another selected package, or of an unselected one [from the same source](#packages-from-the-same-source), apt includes it, and so does the plan.

Naming a package to `apt-get install` overrides both, so the recipe leaves held packages and phased upgrades out of its request.

`apt-get upgrade` also keeps back an upgrade that needs a new package, such as a kernel. A preview shows that upgrade together with the new packages, because a reviewed plan may install them.

### What counts as done

A [source step](apt-sources.md#recover-from-a-failed-or-interrupted-refresh) needs both the reviewed file and a record of the successful refresh. A [`retire` step](apt-sources.md#recover-from-an-interrupted-retirement) is done when the source file and its record are both gone.

After a lost result, a step that installs or upgrades is done when dpkg lists the package as `installed` with exactly the proposed architecture and version. A removal is done when dpkg no longer lists the package or lists only its configuration files. An unpacked or half-configured package is not done, and unfinished work blocks the plan. `adopt`, `release` and `hand-back` change nothing on the machine, so they are never confirmed and are proposed again. The comparison with the other packages needs the result of the recipe itself. After a lost result only the approved steps are checked, so the attempt can end as `verified`. An unfinished package then shows in the next plan.

### Why a plan is stopped

First resolve any [source path problems](apt-sources.md#check-the-source-paths), [source conflicts or unfinished refreshes](apt-sources.md), and any [dropped source that a selected or held package still needs](apt-sources.md#what-the-plan-shows). While a dropped source waits for its packages to go, a package plan [only uninstalls](apt-sources.md#what-the-plan-shows), and stops when apt would install or upgrade a package for that. A package preview shows the transaction and a reason when apt would:

- downgrade, reinstall or remove an installed package that no group selects, except the `uninstall` of a managed package
- upgrade an installed package that no group selects, unless it is [built from the same source](#packages-from-the-same-source) as a selected package that this plan upgrades
- remove, downgrade or reinstall a selected package
- change a package on hold in dpkg
- remove a package that apt protects. These are the packages that dpkg marks as essential or protected, and others such as `apt` itself. This also holds on a Node whose apt configuration allows such a removal. To stop managing one, [hand it back](#release-without-an-uninstall).

The preview gives a reason without steps when it lacks the evidence to compute them:

- dpkg reports a package with unfinished work or one that it requires to be reinstalled. Any apt command would act on that package too.
- a required index is missing or cannot be read. A plan that [only uninstalls](apt-sources.md#what-the-plan-shows) for a dropped source reads no index and does not stop for this.
- a selected package that is neither installed nor held has no candidate in the indexes. The recipe checks for the exact name, because apt would take an unknown name as a pattern or a virtual package and choose another one. A plan that only uninstalls for a dropped source installs nothing and does not stop for this.
- apt cannot satisfy the dependencies, or its report cannot be read in full or disagrees with the dpkg listing.

Every normal package plan makes these checks, even one that turns out to need no transaction, apart from the two exceptions above. A source plan checks the repository declaration and local trust files first and skips the package checks, so it can retry a refresh even when the index is missing. The check of a dropped source reads the dpkg database, apt's candidates and the package lists of that source, and stops the plan when it [lacks one that it needs](apt-sources.md#which-packages-need-a-source). A handback reads only the dpkg database, so its steps can be shown when nothing else can.

A simulation covers packages and versions. It does not show [what else happens](#what-else-happens-on-the-node), or a package that [dpkg could remove by itself](#a-package-that-dpkg-could-remove). It also cannot promise that apt decides the same way later, so every change is [checked again](#how-a-change-runs) while apt holds its lock.
