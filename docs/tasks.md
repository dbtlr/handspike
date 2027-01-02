# Run a recipe task on request or on a schedule

A recipe publishes named tasks beside its [inventory](inventory.md) and [reviewed changes](changes.md). An operator runs one directly. A schedule in the fleet workspace runs the same task unattended. Both reach the same code, checks and history.

```sh
handspike run --state ./hub --recipe homebrew --task update --input '{"formulae":["gh"]}' --preview
handspike run --state ./hub --recipe homebrew --task update --input '{"formulae":["gh"]}'
handspike findings --state ./hub --recipe homebrew
handspike history --state ./hub --recipe homebrew
```

Operator MCP offers the same commands, arguments and structured results. `--node` limits a run to one Node. An omitted `--input` is `{}`. The command waits for every connected Node. A Node that is away is [owed](owed.md) the run and gets it when it returns. Stopping the command does not stop the run, and history holds its result.

## Configure schedules

```json
{
  "timeZone": "America/New_York",
  "nodes": {},
  "recipes": {
    "homebrew": {
      "settings": { "vulnerabilityLookup": true },
      "groups": {},
      "schedules": {
        "quick": { "every": "6h", "run": { "task": "update", "input": { "groups": ["frequent"] } } },
        "morning": {
          "daily": "06:30",
          "run": [{ "task": "update", "input": { "groups": ["common"] } }, { "task": "inspect" }]
        }
      }
    }
  }
}
```

- `timeZone` is an IANA name. It is required when any recipe has a schedule and has no default.
- A schedule has a DNS-label name and exactly one of `daily` (`HH:MM`) and `every`. `every` is a number of hours that divides 24 or minutes that divides 60, such as `6h` or `30m`. Its times count from local midnight.
- `run` is one task or a nonempty ordered list. An omitted `input` is `{}`.
- `on` is optional and [names the Nodes](#name-the-nodes-of-a-schedule) that the schedule covers. Without it a schedule covers every Node that the recipe targets.
- `settings` is optional JSON for the recipe’s tasks. An omitted `settings` is `{}`. Only the workspace can set it. A run request cannot override it.

A local time that a clock change skips is due at the first valid minute after the gap. A repeated `daily` time is due at its first occurrence only. An `every` time is due at each occurrence. Two times that resolve to one instant are due once.

### Name the Nodes of a schedule

```json
"nightly": {
  "daily": "03:00",
  "on": { "nodes": ["node-a"] },
  "run": { "task": "update" }
}
```

`on` takes only `nodes`, a nonempty list of Node names. Tags and the operating system cannot select the Nodes of a schedule. The schedule then covers a Node only when the list names it and the recipe targets it. The list narrows the recipe’s own selection and never widens it. Any recipe can use it, and some tasks [require it](#authority).

- A name without a definition in `nodes` makes the entry of that recipe invalid, as in any selector.
- A named Node that the recipe does not target gets no run and no history entry. When a schedule covers no Node when its run is saved, that run leaves no entry.
- A due time covers the Nodes that the list names when its run is saved. So a run that [waited](#due-and-missed-times) uses the list as it stands when the wait ends, and a Node named in the meantime gets that run.
- An edit of the list does not start the schedule again. Its times, a waiting run and the runs of the other Nodes go on.
- When a schedule has a list that does not name a Node, the runs that it still owes to that Node are [withdrawn](owed.md#end-a-schedules-authority). This includes adding a list to a schedule that had none. Removing the whole `on` withdraws nothing, because the schedule then covers every target.

Update the Agent of each Node before you name it in a schedule. When the Hub also needs an update, update the Agents first, then the Hub, and add the list last. Even an Agent that already runs these schedules needs the update to announce support. A Hub that predates Node lists rejects a workspace that uses them. A Hub that understands lists but does not check support can wait 30 minutes for an Agent that cannot read the request.

The updated Hub checks support on the current connection before sending a task from a schedule with a list, including before each action. If the Agent has not announced support, the Hub sends no such request. It ends the entry immediately with an instruction to update the Agent. With no earlier action the outcome is `refused`. [Earlier results still count](owed.md#when-work-ends-early). This ends that run on that Node, so updating the Agent does not replay it. While a Node is away, the Hub still [owes it the work](owed.md) until it reconnects or the work is withdrawn.

Operator requests and schedules without a list need no such announcement. A list on the recipe alone does not count.

## Authority

| Run | Agent options needed besides `--inventory-as` |
| --- | --- |
| A requested preview, or a requested task that only inspects | None. A preview with an item that needs root also needs the [setup for privileged changes](privileged.md#prepare-a-node) |
| A requested task that acts | `--allow-apply` |
| Any scheduled task | `--allow-apply --allow-scheduled`. Some tasks also need a schedule that names the Node |

`--allow-scheduled` requires `--allow-apply`. The Agent announces both permissions, and the Hub and the Agent each check them. The Agent checks a schedule or an action before it loads recipe code. When a task starts, only the recipe knows whether the task acts, so the SDK helper checks the Agent’s own permission before it calls the recipe’s planner. These checks bound trusted recipes. As with inventory, they do not sandbox them.

A recipe marks an item whose action needs root with `privileged: true`. Root on the Node must have approved the recipe code, the action and [the task by name](privileged.md#how-a-privileged-task-runs). Otherwise the Node refuses the plan of that task, also for a preview, and none of its actions runs.

A recipe can require that one of its tasks runs on a schedule only when that schedule [names the Node](#name-the-nodes-of-a-schedule). The recipe’s code requires this, never the workspace, so leaving out the list cannot widen what runs. The Hub reads from the current workspace whether the schedule names the Node, before the task plans and again before each action, and the recipe [checks it each time](#task-interface), for a privileged action as root. For such a task, being a target of the recipe, a matching tag, another schedule and `--allow-scheduled` are not enough, alone or together. A request by an operator needs no list.

A schedule in a valid workspace is standing approval for the tasks it names, on the Nodes that it covers. A task cannot take on or release management. The Hub refuses a result that would add a managed item or remove one. Adoption, installation, removal and handback stay in the reviewed plan. A withdrawn installation runs no tasks. A changed account or platform refuses the run, as it does for a plan.

## Task interface

A module may export `tasks` using `defineTasks` from `@handspike/api/recipe.js`. The Hub never evaluates it. The Node validates the inputs, settings and state against the recipe’s schemas.

```ts
type Item = { key: string, action: string | null, held?: true, before: Json, reason: string,
  proposed?: Json, privileged?: true, state?: Json }
type Context<G, S, C> = {
  groups: Record<string, G>
  otherGroups: string[]
  managed: Record<string, S>
  settings: C
  schedule: string | null
  scheduleNamesNode: boolean
  preview: boolean
}
type Moved = { key: string, before: Json, after: Json, state?: Json }
type ItemResult =
  | { outcome: 'verified', after: Json, state?: Json, also?: Moved[] }
  | { outcome: 'failed' | 'uncertain', reason: string, also?: Moved[] }
type Action<I, X> = {
  input: z.ZodType<I>
  plan(context: X, input: I): Promise<Item[] | { blocked: string }>
  apply(item: Item, context: X, input: I, time: { startWithin: number }): Promise<ItemResult>
}
type Finding = { id: string, subject: string, severity: 'warning' | 'error', message: string }
type Check =
  | { outcome: 'complete', covered: string[], uncovered: string[], findings: Finding[] }
  | { outcome: 'failed', reason: string }
type Inspection<I, X> = {
  input: z.ZodType<I>
  inspect(context: X & { known: Record<string, string[]> }, input: I): Promise<Record<string, Check>>
}
```

`defineTasks` takes `input` (the group schema), `state`, `settings` and a `tasks` map of actions and inspections. `otherGroups` names the configured groups that do not match this Node, so a recipe can tell a misspelled group from one selected elsewhere. All configured group inputs are validated, as they are for a plan.

`schedule` is the name of the schedule that asked for the run, or null for a request by an operator. `scheduleNamesNode` is true only when that schedule has a list that [names this Node](#name-the-nodes-of-a-schedule). It is false for a schedule without a list and for a request. To require a named Node, refuse in `plan` and again in `apply` when `schedule` is set and `scheduleNamesNode` is not `true`. An older SDK in the workspace leaves the field out, and a missing value must refuse too. A refusal by the planner makes the run `refused`, unless it already has results from before an [interruption](owed.md#interrupted-work). Then it ends early with the [outcome of those results](owed.md#when-work-ends-early). A refusal by `apply` makes its step `failed`.

An action’s planner returns every item it considered. An item with an action will run. `proposed` can hold what the action is meant to leave. Only an item with an action can have the mark `privileged`. A held item explains why it will not. Any other item needs nothing. Such an item may carry `state`, the record that matches what the planner found. The Hub uses it only to settle an action whose result was [lost](owed.md#interrupted-work), under the same rules as the `state` of a result, and never saves it in history. Keys are unique, and `__proto__` is refused as in [a plan](changes.md#recipe-interface). With `preview` the planner changes nothing on the machine, including the manager’s metadata. Otherwise it may refresh that metadata first.

The Hub saves the planned actions as `unattempted`. It then sends each one separately, in order. It saves an action as `uncertain` before sending it, and saves its result before sending the next. The recipe rechecks the item’s precondition and verifies the outcome. Nothing compares the item with a new plan.

For a privileged item `apply` runs as root, but the item comes from the planner under the recipe account. That account may have been taken over, so no field of the item is trusted. Before it changes anything, `apply` must check as root that this task may take the action, that the key is eligible under the groups, the managed items and the input, and that the proposed result and what the native tool will really do agree with what root itself observes. `also` lists other items observed to change during that action. An omitted `state` keeps the previous record. A null `state`, or a `state` for a key that is not already managed, makes the whole result invalid. A thrown error or invalid result is uncertain and changes no managed record.

- After a failed action the remaining items on that Node still run.
- After an uncertain action the rest of that Node’s items are unattempted. The one exception is an item that a new plan holds or omits after its result was [lost](owed.md#interrupted-work).
- When the connection is lost, the rest of the entry is [owed](owed.md#interrupted-work). An action already sent keeps running, so a brief loss never kills an upgrade halfway, and its result is collected when the Node returns.
- Each start, inspection and action has 30 minutes. One that runs out of time is not repeated. `startWithin` tells `apply` how many milliseconds it has left to start its native change. A [privileged action](privileged.md#when-a-change-takes-too-long) that has started gets 15 more minutes to finish.
- If the Node refuses an action that was sent, for example because its approval was withdrawn, nothing ran for it. Its step is `failed` with the reason.

An inspection reports one or more named checks. `covered` lists every subject the check examined, including subjects it established are absent. `uncovered` lists subjects it could not examine. `known` gives the subjects of the stored findings of each check. A completed check lists every one of its known subjects as covered or uncovered, so a warning about a package that is gone can clear. A finding’s subject must be covered, and its ID is unique within the check. Finding messages and the reasons of blocked, failed and uncertain results are limited to 512 characters. Keep raw output, credentials and private state out of all of these values.

## Runs and history

One request or due time is one run with one ID on every Node and task. A due time gets a second run only when the schedule [changed](#due-and-missed-times) since the first one was recorded, and every entry of the first one ended as `skipped` or `missed`. Nodes run at the same time. Each Node works through the ordered list on its own. When a task there ends in anything other than `verified` or `unchanged`, the later tasks are recorded as `skipped` on that Node. Until then the later tasks are `owed`. Each task uses the workspace as it stands when that task runs on the Node.

The history of a recipe gains two entry kinds.

```ts
type Run = {
  kind: 'run'
  id: string
  node: string
  account: string
  revision: string | null
  trigger: { kind: 'operator' } | { kind: 'schedule', name: string, due: string }
  task: string
  input: Json
  at: string
  finishedAt: string | null
  outcome: 'owed' | 'verified' | 'unchanged' | 'partial' | 'failed' | 'uncertain'
    | 'refused' | 'missed' | 'skipped' | 'cancelled' | 'planned'
  reason?: string
  quiet: number
  steps: (Omit<Item, 'state'> & {
    outcome: 'verified' | 'failed' | 'uncertain' | 'unattempted'
    after?: Json
    also?: { key: string, before: Json, after: Json }[]
    reasonForOutcome?: string
  })[]
  checks?: Record<string, { outcome: 'complete' | 'failed', reason?: string,
    uncovered: number, opened: string[], cleared: string[] }>
}
type Unstarted = {
  kind: 'schedule'
  schedule: string
  outcome: 'missed' | 'skipped'
  first: string
  last: string
  count: number
  at: string
  reason: string
}
```

`at` is when the request was accepted or the schedule’s run was saved. `finishedAt` is null while the entry is owed. `account` and `revision` are those of the latest attempt. Until its first attempt, a saved run has the configured account and a null `revision`. A preview always has the revision it was, or would have been, sent with. `steps` holds actions and held items. `quiet` counts the items that needed nothing. The step outcome of an item without an action is `unattempted`.

The outcome of an entry is the first of these that applies:

1. `owed`: the task has not ended. [Work owed to a Node](owed.md) says when it continues.
2. `cancelled`: it was [withdrawn](owed.md#withdraw-owed-work), and the result of every action sent is known.
3. `skipped` or `missed`: the task did not start, or was dropped before any action was sent, as described above, under [due and missed times](#due-and-missed-times) and in [work owed to a Node](owed.md).
4. `refused`: the Hub or the Node declined before sending any action, for example because the Agent did not announce support for a schedule that names Nodes, the planner was blocked or a permission is missing. [Work that ends early](owed.md#when-work-ends-early) covers a later refusal.
5. `uncertain`: the result of an action could not be established.
6. `planned`: a preview found at least one action.
7. `unchanged`: the planner finished and there was no action to take.
8. `verified`: every action was verified or every check completed.
9. `partial`: at least one action was verified or one check completed.
10. `failed`: none was. This includes a task that threw or ran out of time before its first action.

The Hub saves each result as it arrives, so an interruption loses at most the result of one action. While an action is in flight its step reads `uncertain`. A preview returns the same entries and is not saved. Its `steps` list every planner item, including those that `quiet` counts, all `unattempted`. A refused preview has no steps. An inspection has no preview, so that request is refused and changes no findings. A run does not spend a pending plan. The plan becomes stale if the run changed what it was reviewed against.

`handspike run` returns `{ recipe, entries: Run[] }`. History returns previews, attempts, runs and unstarted schedules in the order they were recorded or started. A `--node` filter keeps schedule entries, because they belong to the schedule and not to one Node.

## Due and missed times

The Hub does one refresh, plan, apply or run at a time. A due schedule waits and starts, in due order, as soon as the Hub is free. A schedule has at most one run waiting or active. When it is due again in that time, the new time is recorded as `skipped` and the waiting or active one goes on. Nodes that are owed a run do not keep it active.

A schedule that could not run runs once when it can. When no run was waiting and several of its times passed since the Hub last checked, for example because the Hub was stopped, its machine slept or the workspace was invalid, the latest one runs and the earlier ones are recorded as `missed`. A waiting run stays waiting through a restart and while its workspace is invalid or its record cannot be saved.

One entry covers consecutive missed times of a schedule. The Hub looks back at most 31 days. A schedule starts counting when the Hub first reads it. If a clock correction brings back a time at or before that moment, the time runs only when the Hub reaches it within two minutes, and is otherwise recorded as `missed`. Changing its time, zone or tasks starts it again from that moment and drops a waiting run, which is recorded as `skipped`. Removing it does the same. This includes a change made while the Hub was stopped. The same change ends the runs of that schedule still [owed](owed.md#end-a-schedules-authority) to Nodes. An edit of [its Nodes](#name-the-nodes-of-a-schedule) does none of this, and ends only the runs owed to Nodes that its list does not name.

A time is never decided twice for the same definition of a schedule. If the Hub’s clock was ahead and is corrected, the times it already ran or recorded as missed or skipped do not run when they come round. The exception is a time whose run covered no Node. It left no entry, so it can run when it comes round. A change to the schedule starts it again, so a time that has only `missed` or `skipped` entries from before the change runs when it comes round. A time with any other outcome on any Node, also `refused` or `cancelled`, still never runs again. Runs still owed or waiting for a time that the corrected clock has not reached are [withdrawn](owed.md#end-a-schedules-authority).

## Findings

The Hub keeps findings per Node, task and check, and tells them apart by subject and ID together. An ID is unique within one check, and a later check may use it for another subject. A completed check adds what it found. It clears a stored finding only when the finding’s subject is covered and the finding is no longer reported. An uncovered subject, a failed check, a disabled check and a failed run all leave stored findings in place.

```ts
type Findings = {
  recipe: string
  warning?: string
  entries: {
    node: string
    task: string
    check: string
    lastComplete: string | null
    latest: { at: string, outcome: 'complete' | 'failed', reason?: string }
    uncovered: string[]
    findings: (Finding & { firstSeen: string, lastSeen: string })[]
  }[]
}
```

Findings of Nodes the recipe no longer targets are kept but not listed. When the workspace is invalid, every stored entry is listed with a warning. Reading findings runs no task.

## Apt policy in the example

`update` upgrades packages that the `apt` recipe manages on a Node, on [Debian and Ubuntu](changes.md#debian-and-ubuntu-policy-in-the-example). It needs root, so [approve the bundle, the action `upgrade` and the task](privileged.md#approve-a-bundle) on the Node first.

```sh
handspike run --state ./hub --recipe apt --task update --node node-a --preview
handspike run --state ./hub --recipe apt --task update --node node-a
handspike run --state ./hub --recipe apt --task update --input '{"packages":["curl"]}'
handspike history --state ./hub --recipe apt --node node-a
```

`{}` means every package that this recipe manages on the Node. `packages` names some of them, in the form of a declaration. `groups` narrows them to the ones that those groups select. Give at most one of the two. An unknown group blocks the run on that Node.

A Node that is away is [owed](owed.md) the run. When it returns, the task plans there and upgrades to the versions offered then, not to those of an earlier preview.

The task only upgrades. It never installs, removes, adopts or releases a package, changes no source or key, and never upgrades the whole system. The Node's automatic security updates go on beside it.

### Upgrade on a schedule

A schedule runs the same task with the same checks and holds as a request. This task requires a schedule that [names the Node](#name-the-nodes-of-a-schedule).

To opt one Node in:

1. [Update the Agent and Hub before naming the Node](#name-the-nodes-of-a-schedule) and update the SDK in the workspace. With an older SDK the recipe refuses every schedule. A changed SDK makes another bundle, so [approve it](privileged.md#approve-a-bundle).
2. Make sure that the recipe targets the Node, and that [a request](#apt-policy-in-the-example) works there. Root’s approval of the task covers requests and schedules alike, so there is nothing more to approve.
3. Check that the Node refreshes its package lists, as described [below](#what-runs-and-what-is-held). A schedule does not refresh them either. Without a refresh it finds nothing new and ends as `unchanged`.
4. Start the Agent with `--allow-apply --allow-scheduled`. This lets every recipe with a schedule run on that Node, so read the schedules of the other recipes first.
5. Name the Node in the schedule:

   ```json
   "timeZone": "America/New_York",
   "recipes": {
     "apt": {
       "groups": { "base": { "input": { "packages": ["curl"] } } },
       "schedules": {
         "nightly": { "daily": "03:00", "on": { "nodes": ["node-a"] }, "run": { "task": "update" } }
       }
     }
   }
   ```

6. After the first due time, read `handspike history --state ./hub --recipe apt --node node-a`. Held upgrades wait there for [a review](changes.md#debian-and-ubuntu-policy-in-the-example).

Other Nodes that the recipe targets keep upgrading on request only. A run of this task for a schedule without a list is `refused` on every Node. If the list is removed while a run is in progress, the upgrades that are left change nothing. They end as `failed`, or stay `unattempted` if the task has to plan again after an [interruption](owed.md#interrupted-work).

To opt a Node out, remove its name from the list, also while the Node is away. If it is the last name, remove the schedule, because an empty list is invalid. The Hub then [withdraws](owed.md#end-a-schedules-authority) what the schedule still owes to the Node. An upgrade that was already sent finishes, and its result is recorded. Requests still work. To stop these on the Node too, approve the bundle again without `--task update`.

### What runs and what is held

Each package is an apt transaction of its own, so one that is held or fails does not stop the others. The exception is unfinished work of dpkg: every item after it fails without a change, because any apt command would act on that work too. The item of a package shows the version now in `before` and the offered one in `proposed`. `proposed.also` lists every other package that apt would upgrade with it, by key:

- packages that a group selects and this recipe manages.
- other installed packages [of the same source](changes.md#packages-from-the-same-source) as a selected and managed package that this transaction upgrades.

The record of each managed package that moves follows its new version. A package that is not managed stays so. After a [lost result](owed.md#interrupted-work) only the record of the item's own package is corrected.

An item is held, and its reason says why, when:

- the package is not managed, not installed, or no longer selected by a group. Review a plan for it.
- a newer version is offered, but the package is on hold in dpkg, or its upgrade is released in phases and not offered to this machine yet.
- apt has no candidate from an index, or prefers an older version.
- the upgrade needs new packages. The reason lists all of them. [Review a plan](changes.md#debian-and-ubuntu-policy-in-the-example), which can install them together with the upgrade.
- the upgrade would remove, downgrade or reinstall a package, or would upgrade one that is on hold, that is phased and not offered to this machine yet, or that is in neither of the two groups above.
- apt cannot satisfy its dependencies.
- apt would move a package to a version other than the one that it offers. It does that only on a Node that turns off strict pinning.
- the versions, the simulation or the phasing that apt reports cannot be read in full.

If the [source path check](apt-sources.md#check-the-source-paths) fails, the Node refuses the run. Correct the paths on the Node before retrying. The Node also refuses the run if a [repository](apt-sources.md) needs review or refresh, conflicts with another entry or cannot be inspected. Resolve conflicts and review any source change in a separate plan first. The run is also refused while a repository that no group declares any more is not yet [retired](apt-sources.md#replace-or-retire-a-source). The reason is the one of a stopped plan, or it names the repository and says to preview and apply the plan first. The same Node also refuses the run when the dpkg database cannot be read, dpkg has unfinished work or a required index is missing, as for [a plan](changes.md#why-a-plan-is-stopped).

The task never refreshes the package lists, also not in a run. It offers what the Node's own `apt-get update` last found. Many Nodes run that daily, for example when `unattended-upgrades` is set up. To see whether a Node does, run `apt-config dump APT::Periodic::Update-Package-Lists` there. The [dates of the indexes](inventory.md#check-the-indexes) do not tell when a refresh last succeeded.

### How an upgrade runs

As root, the recipe trusts no part of the item. It reads the Node again and works out the transaction itself.

1. Before anything else, also before it reports a package as already upgraded, it checks that the action is `upgrade`, that a schedule that asked for the run names this Node, that the source checks above pass, that dpkg has no unfinished work, that the indexes are present, and that this run covers the package. The package must be installed, managed and selected by a group.
2. Every rule of [what runs and what is held](#what-runs-and-what-is-held) must hold again for what apt would do now, for the package and for each other one. The list in the item can only narrow that: apt may upgrade no package that the item does not list. One that is listed and has moved meanwhile may be missing.
3. The package must still be as it was planned, and the offered version the same.
4. It carries out the transaction with the [same check under the lock of dpkg](changes.md#how-a-change-runs) as a reviewed change. While apt holds that lock, the recipe also checks steps 1 to 3 again, because an offer or its phasing can change during the wait.

The first row that applies gives the result:

| What happened | Result of the item |
| --- | --- |
| A check of step 1 failed. | `failed`, and no package changed |
| The package has a newer version than in the plan, it is the one that apt offers now, and this action did not upgrade it. An automatic update or an earlier item did, also while this one waited for the lock. | `verified`, with `upgradeCommandRan: false` in `after`. Handspike does not claim that upgrade. |
| The package or its offer changed since the plan, it is held now, a listed package has another offer or changed while this action waited for the lock, or apt would change a package that the item does not list. | `failed`, and no package changed. Run the task again. |
| Another package tool kept its lock for a minute, the time to start was over, a download failed, an archive could not be read, [dpkg could remove a package by itself](changes.md#a-package-that-dpkg-could-remove), or apt ended without a start. | `failed`, and no package changed |
| Apt ran, and dpkg shows the package installed with the offered version. | `verified`, with `upgradeCommandRan: true` in `after` |
| Apt ran, and the package is as it was before or unfinished. | `failed`. The reason says which. |
| The dpkg database cannot be read afterwards, or it is unknown whether dpkg has ended. | `uncertain` |

When no package changed, the reason of a `failed` item says so.

When apt ran, `also` in the result lists every other package whose version or status changed during the action, before and after. Another package tool can have caused such a change. If another package is unfinished afterwards, the item can still be `verified`, and so can a run in which nothing else follows. `after.unfinished` then names that package. Repair it before the next run.

## Homebrew policy in the example

`update` accepts `formulae`, `casks`, `groups` or `all`, alone or `formulae` with `casks`. `{}` means every formula this recipe manages on the Node. `groups` narrows that to the formulae those groups select. A named item that is not managed is held with the reason. An unknown group blocks the run on that Node.

- Casks upgrade only when a request names them. A schedule that names casks is blocked.
- `all` covers every installed formula, managed or not, and never casks. Only a schedule can use it.
- A pinned item is held at its pin. The recipe never unpins.
- Homebrew leaves items of an untrusted tap out of its update report. Such an item is held with availability unknown. The recipe never grants trust.

The run refreshes Homebrew’s metadata once. If that fails, nothing upgrades. A preview skips the refresh, so it can miss newer versions, and it does not predict other packages that would move. `before` holds the installed versions and the offered candidate separately. After an upgrade the recipe lists the installed versions again. The action is verified only if the candidate is installed. An item that an earlier action already brought to its candidate is verified without another command, and `after` says so.

Homebrew may also upgrade dependencies and dependents of the item, or rebuild a dependent that broke. Each one whose installed versions change is listed in `also` with its versions before and after. Homebrew removes old versions of the item it was asked to upgrade. An old version of a dependency it moved can stay installed beside the new one, and `after` lists both. Homebrew’s periodic cleanup of everything else stays off.

`inspect` covers every installed formula and cask. The `lifecycle` check reports deprecated and disabled items from Homebrew’s local metadata. An installed item that Homebrew omits from that metadata, such as one from an untrusted tap, is uncovered in both checks. The `vulnerabilities` check runs only when the `vulnerabilityLookup` setting is true. It uses `brew vulns`, which sends names, source addresses and versions of the installed formulae to OSV.dev. It covers formulae only. Formulae that Homebrew skips, cannot resolve or can only match against a newer version are uncovered.
