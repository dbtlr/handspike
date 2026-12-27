# Run a recipe task on request or on a schedule

A recipe publishes named tasks beside its [inventory](inventory.md) and [reviewed changes](changes.md). An operator runs one directly. A schedule in the fleet workspace runs the same task unattended. Both reach the same code, checks and history.

```sh
handspike run --state ./hub --recipe homebrew --task update --input '{"formulae":["gh"]}' --preview
handspike run --state ./hub --recipe homebrew --task update --input '{"formulae":["gh"]}'
handspike findings --state ./hub --recipe homebrew
handspike history --state ./hub --recipe homebrew
```

Operator MCP offers the same commands, arguments and structured results. `--node` limits a run to one Node. An omitted `--input` is `{}`. The command waits for every Node. Stopping the command does not stop the run, and history holds its result.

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
- `settings` is optional JSON for the recipe’s tasks. An omitted `settings` is `{}`. Only the workspace can set it. A run request cannot override it.

A local time that a clock change skips is due at the first valid minute after the gap. A repeated `daily` time is due at its first occurrence only. An `every` time is due at each occurrence. Two times that resolve to one instant are due once.

## Authority

| Run | Agent options needed besides `--inventory-as` |
| --- | --- |
| A requested preview, or a requested task that only inspects | None |
| A requested task that acts | `--allow-apply` |
| Any scheduled task | `--allow-apply --allow-scheduled` |

`--allow-scheduled` requires `--allow-apply`. The Agent announces both permissions, and the Hub and the Agent each check them. The Agent checks a schedule or an action before it loads recipe code. When a task starts, only the recipe knows whether the task acts, so the SDK helper checks the Agent’s own permission before it calls the recipe’s planner. These checks bound trusted recipes. As with inventory, they do not sandbox them.

A schedule in a valid workspace is standing approval for the tasks it names. A task cannot take on or release management. The Hub refuses a result that would add a managed item or remove one. Adoption, installation, removal and handback stay in the reviewed plan. A withdrawn installation runs no tasks. A changed account or platform refuses the run, as it does for a plan.

## Task interface

A module may export `tasks` using `defineTasks` from `@handspike/api/recipe.js`. The Hub never evaluates it. The Node validates the inputs, settings and state against the recipe’s schemas.

```ts
type Item = { key: string, action: string | null, held?: true, before: Json, reason: string }
type Context<G, S, C> = {
  groups: Record<string, G>
  otherGroups: string[]
  managed: Record<string, S>
  settings: C
  schedule: string | null
  preview: boolean
}
type Moved = { key: string, before: Json, after: Json, state?: Json }
type ItemResult =
  | { outcome: 'verified', after: Json, state?: Json, also?: Moved[] }
  | { outcome: 'failed' | 'uncertain', reason: string, also?: Moved[] }
type Action<I, X> = {
  input: z.ZodType<I>
  plan(context: X, input: I): Promise<Item[] | { blocked: string }>
  apply(item: Item, context: X, input: I): Promise<ItemResult>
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

An action’s planner returns every item it considered. An item with an action will run. A held item explains why it will not. Any other item needs nothing. Keys are unique. With `preview` the planner changes nothing on the machine, including the manager’s metadata. Otherwise it may refresh that metadata first.

The Hub saves the planned actions as `unattempted`. It then sends each one separately, in order. It saves an action as `uncertain` before sending it, and saves its result before sending the next. The recipe rechecks the item’s precondition and verifies the outcome. `also` lists other items observed to change during that action. An omitted `state` keeps the previous record. A null `state`, or a `state` for a key that is not already managed, makes the whole result invalid. A thrown error or invalid result is uncertain and changes no managed record.

- After a failed action the remaining items on that Node still run.
- After an uncertain action, or when the Node’s connection is lost between actions, the rest of that Node’s items are unattempted.
- Each start, inspection and action has 30 minutes. An action already sent keeps running if the connection drops, so a brief loss never kills an upgrade halfway. Its result is then uncertain.

An inspection reports one or more named checks. `covered` lists every subject the check examined, including subjects it established are absent. `uncovered` lists subjects it could not examine. `known` gives the subjects of the stored findings of each check. A completed check lists every one of its known subjects as covered or uncovered, so a warning about a package that is gone can clear. A finding’s subject must be covered, and its ID is unique within the check. Finding messages and the reasons of blocked, failed and uncertain results are limited to 512 characters. Keep raw output, credentials and private state out of all of these values.

## Runs and history

One request or due time is one run with one ID on every Node and task. Nodes run at the same time. Each Node works through the ordered list on its own. When a task there ends in anything other than `verified` or `unchanged`, the later tasks are recorded as `skipped` on that Node. The Hub saves the later tasks as `skipped` when the run starts and replaces each one as it begins, so an interruption leaves the same record. A run uses the workspace as resolved when it starts.

The history of a recipe gains two entry kinds.

```ts
type Run = {
  kind: 'run'
  id: string
  node: string
  account: string
  revision: string
  trigger: { kind: 'operator' } | { kind: 'schedule', name: string, due: string }
  task: string
  input: Json
  at: string
  finishedAt: string | null
  outcome: 'verified' | 'unchanged' | 'partial' | 'failed' | 'uncertain'
    | 'refused' | 'missed' | 'skipped' | 'planned'
  reason?: string
  quiet: number
  steps: (Item & {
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

`steps` holds actions and held items. `quiet` counts the items that needed nothing. The step outcome of an item without an action is `unattempted`.

The outcome of an entry is the first of these that applies:

1. `skipped` or `missed`: the task did not start, as described above and under [due, waiting and missed](#due-waiting-and-missed).
2. `refused`: the Node declined to start, for example because the planner was blocked or a permission is missing.
3. `uncertain`: the result of an action could not be established, or the Hub stopped before the task ended.
4. `planned`: a preview found at least one action.
5. `unchanged`: the planner finished and there was no action to take.
6. `verified`: every action was verified or every check completed.
7. `partial`: at least one action was verified or one check completed.
8. `failed`: none was. This includes a task that threw, ran out of time or lost its connection before its first action.

An operator run on a disconnected Node is `refused`. A scheduled one is `missed`.

Before a task starts the Hub saves its entry as `uncertain` with no finish time, then replaces it as results arrive. An interrupted run stays uncertain, with the results already verified. Nothing resumes or repeats it. A preview returns the same entries and is not saved. Its `steps` list every planner item, including those that `quiet` counts, all `unattempted`. An inspection has no preview, so that request is refused and changes no findings. A run does not spend a pending plan. The plan becomes stale if the run changed what it was reviewed against.

`handspike run` returns `{ recipe, entries: Run[] }`. History returns previews, attempts, runs and unstarted schedules in the order they were recorded or started. A `--node` filter keeps schedule entries, because they concern every Node.

## Due, waiting and missed

The Hub does one refresh, plan, apply or run at a time. It refuses an operator request while another is active. A due schedule waits instead and starts, in due order, as soon as the Hub is free. A schedule has at most one run waiting or active. When it is due again in that time, the new time is recorded as `skipped`.

Missed work never starts late. These due times are recorded as `missed` with the reason and do not run:

- Times that passed while the Hub was stopped, including a run that was still waiting.
- Times the Hub noticed more than two minutes late, such as after its machine slept or while the workspace was invalid.
- A waiting run whose workspace is invalid when its turn comes.

One entry covers consecutive missed times of a schedule. The Hub looks back at most 31 days. A schedule starts counting when the Hub first reads it. Changing its time, zone or tasks starts it again from that moment and drops a waiting run, which is recorded as `skipped`. Removing it does the same. When the Hub starts, it first records the times missed under the schedules it last read, and then applies any change made while it was stopped.

## Findings

The Hub keeps findings per Node, task and check. A completed check adds what it found. It clears a stored finding only when the finding’s subject is covered and the finding is no longer reported. An uncovered subject, a failed check, a disabled check and a failed run all leave stored findings in place.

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

## Homebrew policy in the example

`update` accepts `formulae`, `casks`, `groups` or `all`, alone or `formulae` with `casks`. `{}` means every formula this recipe manages on the Node. `groups` narrows that to the formulae those groups select. A named item that is not managed is held with the reason. An unknown group blocks the run on that Node.

- Casks upgrade only when a request names them. A schedule that names casks is blocked.
- `all` covers every installed formula, managed or not, and never casks. Only a schedule can use it.
- A pinned item is held at its pin. The recipe never unpins.
- Homebrew leaves items of an untrusted tap out of its update report. Such an item is held with availability unknown. The recipe never grants trust.

The run refreshes Homebrew’s metadata once. If that fails, nothing upgrades. A preview skips the refresh, so it can miss newer versions, and it does not predict other packages that would move. `before` holds the installed versions and the offered candidate separately. After an upgrade the recipe lists the installed versions again. The action is verified only if the candidate is installed. An item that an earlier action already brought to its candidate is verified without another command, and `after` says so.

Homebrew may also upgrade dependencies and dependents of the item, or rebuild a dependent that broke. Each one whose installed versions change is listed in `also` with its versions before and after. Homebrew removes old versions of the item it was asked to upgrade. An old version of a dependency it moved can stay installed beside the new one, and `after` lists both. Homebrew’s periodic cleanup of everything else stays off.

`inspect` covers every installed formula and cask. The `lifecycle` check reports deprecated and disabled items from Homebrew’s local metadata. An installed item that Homebrew omits from that metadata, such as one from an untrusted tap, is uncovered in both checks. The `vulnerabilities` check runs only when the `vulnerabilityLookup` setting is true. It uses `brew vulns`, which sends names, source addresses and versions of the installed formulae to OSV.dev. It covers formulae only. Formulae that Homebrew skips, cannot resolve or can only match against a newer version are uncovered.
