# Take over a package manager from another updater

Move the packages of one Node from an existing updater, such as a daily `brew upgrade` job, to a Handspike recipe. You can also give them back. The examples use Homebrew.

Keep one rule throughout: at most one automatic writer per Node. Handspike and another updater do not wait for each other. Homebrew locks single formulae and its own metadata update, not a whole apply, so two updaters can mix their work.

The order of the steps enforces the rule. An Agent without `--allow-apply` [refuses every apply and every task that acts](changes.md#permission-and-scope). While the old updater can still write, the Agent does not have that permission.

## Before you start

- Hand over one Node at a time, while it is awake and connected. For a Node that is away, wait until it returns.
- Start its Agent without `--allow-apply`. Set `--inventory-as` to the account that owns the package manager. If the Agent runs as another user, it also needs [`--inventory-sudo`](inventory.md#operator-contract).
- List everything that writes to the package manager on that Node: scheduled jobs, deployment tools, and scripts that other tools call.
- Save the definition of the old job. You need it to give the Node back.
- Save the installed names and versions, the taps, and the pins. You compare them at the end.
- Try the steps on a disposable Node first.

## Hand over a Node

1. Take the package manager out of the old updater on that Node. If the same job updates other tools, keep those steps. Check that they do not depend on a step you remove.
2. Make sure that no other tool restores the old job, for example at its next deployment.
3. Check that the old job is not running and that the scheduler holds the new version of it.
4. Restart the Agent with the same options, and add `--allow-apply --allow-scheduled`.
5. In `fleet.json`, select the recipe for the Node, for example with a tag. List the packages that you want Handspike to manage. If the recipe already has a schedule, it covers this Node from now on, unless the schedule [names its Nodes](tasks.md#name-the-nodes-of-a-schedule). Then add this Node to that list after step 7.
6. Run `handspike plan --state ./hub --recipe homebrew --node node-a`. A package that is already installed shows `adopt`, which changes nothing on the Node. An `install` means that a listed package is missing. Read every step.
7. Apply the plan by its ID, and plan again. The new plan has no actions.
8. If the recipe has no schedule yet, add one and set `timeZone`. To cover every installed formula, also those that Handspike does not manage, use the `all` input of the `update` task:

   ```json
   "schedules": {
     "morning": { "daily": "06:30", "run": { "task": "update", "input": { "all": true } } }
   }
   ```

9. After the first due time, read `handspike history --state ./hub --recipe homebrew --node node-a`. Compare the Node with the state that you saved.

A schedule never upgrades casks. Request those by name, as [recipe tasks](tasks.md#homebrew-policy-in-the-example) describes.

### If the Node was asked too early

A request can reach a Node that still has its old updater, for example because its tag already selects the recipe. The Agent refuses it, and the entry ends as `refused`. Nothing changes on the Node, and the refused work does not start later. After the handover, make a new plan or request the run again.

## Give a Node back

Do this while the Node is connected, and finish every step before the next one. The old updater returns last.

1. Run `handspike history --state ./hub --recipe homebrew --node node-a --owed`. Wait for that work to end, or [cancel](owed.md#cancel) it. Until step 4 is `verified`, nobody may request another normal apply of this recipe for the Node. **Do not skip this step.** Owed work follows `fleet.json` as it stands when the work runs, so an owed apply uninstalls the packages that you deselect in the next step.
2. In `fleet.json`, change the selection so that this recipe no longer selects the Node. Keep the recipe and the Node's definition.
   - If only this recipe selects by a tag, remove that tag from the Node.
   - If a schedule of this recipe [names its Nodes](tasks.md#name-the-nodes-of-a-schedule), remove this Node from that list too. If it is the last name, remove the schedule.
   - If another recipe selects by the same tag, keep the tag and change this recipe's own `on`. Removing a shared tag also withdraws the Node from the other recipe. An apply that the other recipe still owes then uninstalls its packages.
   - Scheduled runs of this recipe stop on the Node when the recipe's own `on` no longer matches it. A recipe without `on` selects every Node, so removing a tag that only its groups use does not stop them.
3. Run `handspike plan --state ./hub --recipe homebrew --node node-a --hand-back`. Every step shows `hand-back`. **Do not apply a plan without `--hand-back` here.** It would uninstall the packages that lost their selection.
4. Apply the plan by its ID. Continue only when the outcome is `verified`. The packages stay installed, and Handspike no longer manages them. If the outcome is `owed`, leave the Agent's permissions as they are. Wait until the Node returns and `handspike history` shows this apply as `verified`. An Agent that restarts without the permissions refuses the owed handback, and Handspike still manages the packages.
5. Restart the Agent without `--allow-apply` and `--allow-scheduled`. This stops changes by every recipe on the Node.
6. Restore the old updater. A scheduler that catches up on missed times can start it at once.
7. Compare the Node with the state that you saved.

## What this does not cover

- A `brew` command that a person, an agent, or a script runs by hand is not part of the handover, and nothing stops it during an apply. The recipe checks each package before and after it acts, and reports a result that it cannot confirm. It cannot prevent the overlap. In a test where Handspike and the old updater ran together, the old job failed and skipped its remaining steps.
- Handspike keeps the old version of a dependency that moved along with another package. An updater that runs `brew upgrade` without names removes it. See the [Homebrew policy](tasks.md#homebrew-policy-in-the-example).
- An updater that you restore continues with its own rules. It does not know what Handspike pinned, held, or reported.
