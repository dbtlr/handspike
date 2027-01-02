# Work owed to a Node

You ask for work once. The Hub does it as soon as it can. An apply, a task run or a scheduled run that cannot finish now stays **owed**. It runs when the Node returns, without a second approval, and it never expires. A change of a recipe that requires [exact review](changes.md#exact-review) runs only as it was approved, and otherwise ends and asks for a new review. This page states the rules that [changes](changes.md) and [tasks](tasks.md) share.

```sh
handspike apply --state ./hub --recipe homebrew --plan <id>
handspike history --state ./hub --recipe homebrew --owed
handspike cancel --state ./hub --recipe homebrew --id <id>
```

For example, you drop `zellij` from `fleet.json` while a laptop sleeps. `plan` gives the laptop a plan ID without steps, and `apply` with that ID answers `owed`. When the laptop wakes, its Agent reconnects. The Hub plans there, uninstalls `zellij` and records the verified steps in the same history entry.

## What a request returns

The Hub saves a request before it does anything else, so a restart cannot lose it. A request has one entry per Node, and for a run one per Node and task. Every entry starts as `owed`, with a null `finishedAt` and a reason such as a disconnected Node, a busy Hub or work in progress. An entry that ends gets another outcome and a finish time. A request is complete when none of its entries is `owed`.

`apply` and `run` wait for the Hub to be free, and until each connected Node has ended or cannot continue. Then they return every entry, including those still owed. If you stop the command, the request continues. `plan` and an inventory refresh are still refused while the Hub is busy.

A run preview is never owed. On a disconnected Node it is `refused`.

## When owed work runs

The Hub looks for owed work when a Node connects and once a minute. It takes its turn like any other work. Nodes run side by side. Each Node takes its own owed entries of every recipe in the order they were requested, before it starts newer work. An entry that cannot run yet is passed over and does not hold later work. If the connection drops again, the rest stays owed.

Owed work follows the workspace as it stands when it runs, never a saved copy. An apply with [exact review](changes.md#exact-review) also needs that workspace to be the one that was reviewed:

- An apply plans again on the Node and carries out that plan, or with exact review only the approved steps. If the review or the new plan has a [privileged action](privileged.md#how-a-privileged-change-runs), every action must equal a reviewed step on every field, in the reviewed order, and the code, inputs, account and managed records must be the reviewed ones. A package dropped twice, or added and dropped, while the Node was away ends as `fleet.json` now says. Every other edit made since then applies too, including a removal. A reviewed plan that only waits for a busy Hub is different: while its Node stays connected it [keeps its exact steps](changes.md#nodes-that-are-away).
- A task plans again with the current groups, settings and managed items. A [privileged task](privileged.md#how-a-privileged-task-runs) needs the approval that the Node has then. An update of a package that is no longer installed or managed is held, never reinstalled.
- If the workspace is invalid, the recipe does not build, the recipe’s schema rejects a group input, the settings or a managed record, or the Node’s definition is missing, the work stays owed until that is repaired. Nothing is removed because configuration is missing. With exact review, before anything is sent, an edited group input ends the apply as `stale`, also when the schema rejects it.
- If the schedule that asked for a run has a [list of Nodes](tasks.md#name-the-nodes-of-a-schedule) that does not name this Node, the run is [withdrawn](#end-a-schedules-authority).
- If the recipe no longer targets the Node, the entry ends. An apply ends only if the recipe also manages nothing there, because it still has items to remove otherwise. With exact review, a withdrawal that came after the review ends the apply in both cases. A withdrawal that was itself reviewed runs as approved.

### When work ends early

A refused permission, missing [support for a schedule that names Nodes](tasks.md#name-the-nodes-of-a-schedule), a changed account, a request input that the task’s schema rejects, a blocked planner, a second stale plan, a recipe that refuses the transaction at the last moment, with exact review any difference from what was approved, a privileged change that differs from its review, a plan too large to send and a recipe that no longer targets the Node all end an entry early. They are reported and not retried. An action of a task that the [root helper refuses](privileged.md#how-a-privileged-task-runs) after it was sent does not. Its step is `failed`, like any other failed action. The reason says which one it was. The outcome depends on the actions of the entry:

- If no action ran, the outcome names the cause: `refused` for a permission, missing schedule support, an account, an input, a planner or a refused transaction, `stale` or `failed` for the plan, and for the recipe `skipped` for a run and `unchanged` for an apply. With exact review, an approved apply is `stale` for an account or a recipe that no longer targets the Node too, and an apply without reviewed steps is `refused` when the account changed or a plan on the Node has an action. It stays `unchanged` when the recipe no longer targets the Node and manages nothing there. A [privileged change](privileged.md#how-a-privileged-change-runs) that differs from its review is `stale`, or `refused` if nothing was reviewed.
- If actions have results, the outcome is the one that all actions of the entry add up to, including those left `unattempted`. One verified and one unattempted action give `partial`.
- If an action’s result is lost, that step and the entry end as `uncertain`. A lost step that was [established afterwards](#interrupted-work) is `verified` instead and counts as such, so the entry can then end as `verified` too.

An apply that ends because something differs from its review, because nothing was reviewed and the new plan has a privileged action, or because exact review found nothing reviewed, also has [`needsReview`](changes.md#hub-record).

A failed action is reported and not retried either. In a task the other items still run. In an apply it ends the attempt. The remaining steps do not run, unless the recipe carries out all steps [as one transaction](changes.md#recipe-interface). If a remaining step has an earlier result that is lost, that step and the attempt end as `uncertain`.

## Interrupted work

Work is interrupted when the connection, the Hub or the Agent stops before the Hub has the result. The entry stays owed. A plan or an inspection that was interrupted starts again.

An action already sent keeps running on the Node if the connection drops. The Agent keeps the result of its last action in memory until a newer action replaces it. Before the Hub sends anything else to a Node that has an action without a result, it asks for that result by its command ID:

1. If the Agent has the result, the Hub records it as if it had arrived on time. If the action still runs, the Agent answers when it ends.
2. If the Agent does not know the command, for example because it restarted, the result is lost. For a [privileged change](privileged.md#when-the-agent-stops-during-a-change), also one of a task, only the root helper can say so. The Hub plans again on the Node and looks up the item:
   - The plan proposes an action for it, the same or another. The Hub carries it out, unless it belongs to a [privileged change](privileged.md#how-a-privileged-change-runs) that differs from its review. After an install that did finish, Homebrew’s plan proposes to adopt the package. The step then gives the reason that an earlier `install` was sent and its result was lost.
   - Nothing is left to do for it. The Hub records it as `verified` with what the planner found and the reason that it was checked after an interruption. A step of a reviewed change also gets `attribution: 'unconfirmed'`. History does not claim which action caused that state. A task item can carry the matching `state`. A step of a reviewed change has none, so its managed record stays as it was. For an apply this holds only if the code, the group inputs, the groups that select the Node, the withdrawal status and the managed records are still the ones it was sent with. After any change to them, also an unrelated one, the step and the entry end as `uncertain`, because the plan may only show that nobody wants the step any more. The other items continue, unless a privileged change ends for a new review. A task has no such limit, because its planner holds or leaves out an item that it no longer considers.
   - It is held or missing from the plan. Its step stays in the entry as `uncertain`. The other items continue, because the new plan is fresh evidence for them, and the entry ends as `uncertain`.

With [exact review](changes.md#exact-review) the second case is stricter, because a new plan is no approval:

1. The Hub resolves the workspace and compares the target, its withdrawal status, the code, the group inputs, the account, the platform and the managed records with the approval. Records that this attempt saved in step 3 are not a difference. While the workspace is invalid, the recipe does not build or the Node’s definition is missing, the apply stays owed.
2. In one exchange the Node confirms which of the lost steps are done and plans again, with the workspace as it is now. If the recipe no longer targets the Node and manages nothing there, or the account or platform changed, there is no exchange and nothing is confirmed.
3. The Hub records each confirmed step as `verified` with `attribution: 'unconfirmed'`, also when the planner is blocked. It saves the managed state of these steps only if step 1 found no difference and the workspace is still the same after the exchange. Otherwise that state would come from groups that nobody reviewed, so the managed records stay as they were and a new reviewed plan settles them.
4. If step 1 found a difference, or the workspace changed during the exchange, the apply ends with `needsReview`.
5. If every approved action has a result, the apply ends as `verified`. If the planner is blocked or the Node no longer permits changes, it ends without `needsReview`.
6. The Hub compares the new plan with the approved steps that this attempt has not confirmed, in order and on every field, including approved steps without an action. It leaves out a step of the new plan that has no action and whose item this attempt confirmed. If they are equal, it sends the complete new plan, which the Node compares once more before it acts. Only the remaining actions run. If they differ, or if the approved steps had a privileged action and no remaining action has the mark, the apply ends with `needsReview`. Examples of a difference are another version, a new dependency, another action, an action for a confirmed item, and an approved action that is neither confirmed nor proposed again.

When an apply ends here, its steps that were not confirmed are `uncertain`, also one that the new plan still proposes, because an attempt at it may have started. If the connection or the Hub stops on the way, the Hub starts again at step 1 with the steps that are not yet recorded.

The same item never runs again after a second lost result. Its step ends as `uncertain`, and so does the entry, without another plan. An apply sends its steps together, so there the limit counts for the whole apply, and every step that was sent counts as an action without a result. An answer that the Agent did give, but that establishes no result, is `uncertain` at once.

After an interruption, steps that have a result stay in the entry and are not acted on again. The new plan replaces the others. With exact review the approved steps stay as they are.

An action ends with its Agent, whether the Agent is stopped or killed, so a new plan does not run beside an action whose result was lost. After a kill this needs a recipe that awaits its work. Code that blocks the event loop can outlive the Agent for as long as it blocks.

A [privileged change](privileged.md#when-the-agent-stops-during-a-change) is the exception. It goes on without the Agent, and the restarted Agent gets its result from the root helper, or waits for it.

## Withdraw owed work

Four things withdraw an entry that has not ended: an operator cancels it, a newer request replaces it, a handback before it ended without releasing everything it should, or its schedule loses its authority. The Hub sends nothing more for a withdrawn entry. What happens to it depends on what was sent before:

- If no action was sent, it ends at once. A cancelled or replaced request, or one behind such a handback, ends as `cancelled`, a schedule’s older time as `missed`, and a schedule that changed or whose list does not name the Node as `skipped`.
- If every action sent has a result, it ends at once as `cancelled` and keeps those results.
- If an action has no result yet, the entry stays `owed`, with a reason that says it was withdrawn. The Hub collects that result from the Node and the entry ends as `cancelled`. If a transaction [gave a reason](changes.md#recipe-interface), it follows the one of the withdrawal. If the result is lost, the step and the entry end as `uncertain`. The Hub does not plan again.

An apply that was already sent finishes all its steps, because they are sent together. A plan or an inspection in progress is dropped.

### Cancel

`handspike cancel --id <id>` withdraws what is still owed of one request. The ID is the run’s `id` or the apply’s `planId`. `--node` limits it to one Node. Cancelling does not wait for the Hub to be free. The command returns `{ recipe, entries }` with the entries it withdrew, including one that stays `owed` until its action ends. An unknown ID, or one with nothing owed, is a request error.

`handspike history --owed` lists only owed entries. Both commands are available over operator MCP.

### Replace

A newer apply replaces an older owed apply of the same recipe on the same Node. A normal apply never replaces a handback, so what you asked to keep is released first and then left alone. If a handback ends without releasing everything it should, the normal applies of that recipe already owed behind it on that Node are withdrawn, because they would remove those items. A handback that was itself withdrawn, by a cancel or by a newer handback, withdraws nothing else. A new plan alone replaces nothing that was already applied.

A newer time of a schedule replaces what an older time of it still owes to that Node. A Node that was away for a week therefore runs each schedule once.

### End a schedule’s authority

A schedule is authority only while the workspace holds it. If its time, zone or tasks change, or it is removed, the runs it still owes are withdrawn. An invalid workspace changes nothing until it is repaired.

A schedule can [name the Nodes](tasks.md#name-the-nodes-of-a-schedule) that it covers. When it has a list that does not name a Node, the runs that it still owes to that Node are withdrawn, also while the Node is away. What it owes to other Nodes goes on.

The Hub compares the schedules in the workspace with the runs they owe every few seconds, and again before it starts work and before each action. A run that it withdrew stays withdrawn. If you name the Node again later, its next run there is the next one that the Hub saves. The Hub does not see an edit that you undo before it looks, for example while it is stopped. The run then stays owed. To end a run for certain, [cancel](#cancel) it.

A Node that the recipe itself no longer targets is different. Its run ends when the Node returns, if the recipe still does not target it then.

A due time more than two minutes ahead of the Hub’s clock was decided while the clock was wrong. A run owed or waiting for such a time is withdrawn, and ends as `missed` if no action was sent. If the Hub had already started a run for that time, that run replaced an older one that a Node was owed, and the older one stays withdrawn. That Node can therefore lose a run that it was rightly owed. Due times that the Hub recorded while its clock was ahead [do not run](tasks.md#due-and-missed-times) when they come round, so the Node next runs the schedule at the first due time after them, or earlier if the schedule changes.
