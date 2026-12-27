# Work owed to a Node

You ask for work once. The Hub does it as soon as it can. An apply, a task run or a scheduled run that cannot finish now stays **owed**. It runs when the Node returns, without a second approval, and it never expires. This page states the rules that [changes](changes.md) and [tasks](tasks.md) share.

```sh
handspike apply --state ./hub --recipe homebrew --plan <id>
handspike history --state ./hub --recipe homebrew --owed
handspike cancel --state ./hub --recipe homebrew --id <id>
```

For example, you drop `zellij` from `fleet.json` while a laptop sleeps. `plan` gives the laptop a plan ID without steps, and `apply` with that ID answers `owed`. When the laptop wakes, its Agent reconnects. The Hub plans there, uninstalls `zellij` and records the verified steps in the same history entry.

## What a request returns

The Hub saves a request before it does anything else, so a restart cannot lose it. A request has one entry per Node, and for a run one per Node and task. Every entry starts as `owed`, with a null `finishedAt` and a reason such as a disconnected Node, a busy Hub or work in progress. An entry that ends gets another outcome and a finish time. A request is complete when none of its entries is `owed`.

`apply` and `run` wait for the Hub to be free and for the connected Nodes to end. Then they return every entry, including those still owed. If you stop the command, the request continues. `plan` and an inventory refresh are still refused while the Hub is busy.

A run preview is never owed. On a disconnected Node it is `refused`.

## When owed work runs

The Hub looks for owed work when a Node connects and once a minute. It takes its turn like any other work. Nodes run side by side. Each Node ends its own owed entries of every recipe in the order they were requested, before it starts newer work. If the connection drops again, the rest stays owed.

Owed work follows the workspace as it stands when it runs, never a saved copy:

- An apply plans again on the Node and carries out that plan. A package dropped twice, or added and dropped, while the Node was away ends as `fleet.json` now says. Every other edit made since then applies too, including a removal.
- A task plans again with the current groups, settings and managed items. An update of a package that is no longer installed or managed is held, never reinstalled.
- If the workspace is invalid, the recipe does not build or the Node’s definition is missing, the work stays owed until that is repaired. Nothing is removed because configuration is missing.
- If the recipe no longer targets the Node and manages nothing there, a run ends as `skipped` and an apply as `unchanged`.

A refused permission, a changed account, a blocked planner and a failed action end the entry, as they do on a Node that never left. They are reported and not retried.

## Interrupted work

Work is interrupted when the connection, the Hub or the Agent stops before the Hub has the result. The entry stays owed. A plan or an inspection that was interrupted starts again.

An action already sent keeps running on the Node if the connection drops. The Agent keeps the result of its last action in memory. When the Node returns, the Hub first asks for that result by its command ID, before it sends anything else:

1. If the Agent has the result, the Hub records it as if it had arrived on time. If the action still runs, the Agent answers when it ends.
2. If the Agent does not know the command, for example because it restarted, the result is lost. The Hub plans again on the Node and compares:
   - The action is proposed again. The Hub carries it out.
   - Nothing is left to do for that item. The Hub records it as `verified` with the state it found and the reason that it was checked after an interruption. History does not claim which action caused that state.
   - The item is held or missing from the plan. Its step ends as `uncertain`.

The same item never runs again after a second lost result. Its step ends as `uncertain`, and so does the entry. A reviewed apply sends its steps together, so there the limit counts for the whole apply. An answer that the Agent did give, but that establishes no result, is `uncertain` at once.

Items that already have a result in this request are not acted on again. After an interruption the remaining items are those the new plan proposes.

An Agent that is stopped normally ends its action. If the Agent is killed, the action can outlive it. The recipe then relies on its manager to refuse overlapping work, as Homebrew does with its locks.

## Cancel owed work

`handspike cancel --id <id>` withdraws what is still owed of one request. The ID is the run’s `id` or the apply’s `planId`. `--node` limits it to one Node. Cancelling does not wait for the Hub to be free. The entries end as `cancelled` and keep the results they already have. An action in progress cannot be stopped: it finishes, its result is recorded and nothing follows it. The command returns `{ recipe, entries }` with the entries it ended. An unknown ID, or one with nothing owed, is a request error.

`handspike history --owed` lists only owed entries. Both commands are available over operator MCP.

## Requests that replace each other

A newer apply of the same recipe on the same Node replaces an older one that is owed and has sent no action. The older entry ends as `cancelled` with that reason. This lets a handback replace an uninstall that has not happened. A new plan alone replaces nothing that was already applied.

A newer time of a schedule replaces that schedule’s owed entries on a Node where no action was sent. They end as `missed`. A Node that was away for a week therefore runs each schedule once.

A schedule is authority only while the workspace holds it. If its time, zone or tasks change, or it is removed, its owed entries on which no action was sent end as `skipped`. An interrupted entry only settles the action already sent, and its other items stay `unattempted`. An invalid workspace changes nothing until it is repaired.
