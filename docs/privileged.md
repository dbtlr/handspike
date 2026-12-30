# Allow privileged changes on a Node

Some changes need root, such as a system package. Handspike never gives root to the account that runs recipes. Instead, the Node keeps a list of the exact recipe code that may make privileged changes, and of the actions it may be asked for. Only root on that Node can change the list. The Hub cannot.

This needs Linux with systemd and the unified control group hierarchy (cgroup v2), as on Debian 13 and Ubuntu 26.04. On a Node without systemd a privileged step is always refused.

## How a privileged change runs

A recipe [marks each step that needs root](changes.md#recipe-interface). A preview shows the mark as `"privileged": true`. When a reviewed apply has a marked action, the Agent sends the whole apply to a root helper, and the other steps of that apply run as root too. So every action that such an apply can hold needs approval, marked or not. An apply without a marked action runs under the recipe account, as before. Inventory, previews, [tasks](tasks.md) and the [confirmation](changes.md#exact-review) of a lost result never use the helper.

systemd starts the helper when the Agent connects to a socket that only the Agent's own account can open. Before the helper loads any recipe code it checks that:

- the request is a reviewed apply with at least one marked action
- the time limit of the apply is not over, counted from when the Agent took it on
- the helper has not reported this request as unknown before
- the SHA-256 of the code it received is in the approval list
- that approval names every action in the request, marked or not
- the request is for the recipe account that root named in the service unit
- the socket is open only to its owner, and the owner is not that recipe account
- no other privileged change holds the helper, and no program of the last one still runs.

It then runs the recipe's planner as root and compares every step with the steps that the Hub sent as reviewed, as [every apply does](changes.md#recipe-interface). A difference refuses the whole plan.

When an apply has a marked action, in its review or in a new plan on the Node, only reviewed actions run, and only through the helper. Every action of the new plan must equal a reviewed step on every field, in the reviewed order, and at least one must carry the mark, because the helper accepts no other apply. The code, every group input of the recipe, the account, the platform and the managed records must be the reviewed ones too, because a step need not show every input it acts on. An edit to a group that does not select the Node counts as well. If anything differs, the apply ends with [`needsReview`](changes.md#hub-record) and nothing more is sent. A new plan without any action ends the apply as usual. A missing approval or permission ends it for that reason, without `needsReview`.

This also holds for work [owed](owed.md) to a Node that was away, which otherwise follows the workspace. So a plan ID without steps never allows a marked action.

## What an approval means

- **Approved code has full root access while it applies.** The approved actions limit what the code can be asked to do. They do not limit what the code could do. Read the recipe and its dependencies before you approve them.
- **An approval covers one exact bundle.** The bundle is the recipe and everything it imports. A changed dependency makes another bundle, even when the recipe has the same name.
- **An approval does not cover inputs.** The groups in `fleet.json` are not part of the bundle. An edit there needs a new plan and review, not a new approval. The Node does not check who chose the inputs. The Hub sends them, so approve only code that is safe as root for every input it accepts. Keep declarations and public keys in the inputs, not in recipe code.
- **The Agent's account is trusted to pass on the review.** A process under that account can ask approved code for approved actions, with inputs of its choice, without a review. It cannot make the helper load code that is not approved. So give the Agent an account that runs nothing else.

This code approval replaces no other permission. The Agent still needs `--allow-apply`, and each plan still needs its own review and approval.

## Prepare a Node

1. Create an account for the Agent that nothing else uses, such as `handspike`. Give it the Node's pairing file, readable only by that account.
2. Install `handspike-agent` at `/usr/local/bin/handspike-agent`, owned by root and writable only by root.
3. Let the Agent's account switch to the recipe account, here `user`, with this sudo rule. Add no rule for root, and none for the recipe account.

   ```text
   handspike ALL=(user) NOPASSWD: /usr/bin/env
   ```

4. Copy [`handspike-privileged.socket`](../apps/agent/systemd/handspike-privileged.socket) and [`handspike-privileged@.service`](../apps/agent/systemd/handspike-privileged@.service) to `/etc/systemd/system/`. In the service unit, replace `CHANGE_ME` with the recipe account, here `user`. The helper refuses every request until you do. If the Agent's account is not `handspike`, change `SocketUser` in the socket unit. Never set it to the recipe account. Then run `systemctl daemon-reload` and `systemctl enable --now handspike-privileged.socket` as root.
5. Run the Agent as a service under its own account: `handspike-agent serve --pairing <file> --inventory-as user --inventory-sudo --allow-apply`.

If the recipe account can already become root, for example through its own sudo rule, this isolation protects nothing.

## Approve a bundle

1. On a machine you trust, check out the workspace and review the recipe, its dependencies and the lockfile. Install the dependencies, then print the digest:

   ```sh
   handspike-hub bundle apt --fleet ./fleet --out ./apt.js
   ```

   The answer holds the recipe name, the SHA-256 as `bundle` and the path of the written file. The same sources, installed dependencies and Handspike build give the same digest on another machine. If a dependency uses its own location, such as `__dirname`, the build writes that folder into the bundle. The workspace must then have the same absolute path on both machines. Leave out `--out` to print the name and the digest without writing a file. This command does not need a running Hub.

2. On the Node, approve that digest and each action the recipe may be asked for:

   ```sh
   sudo handspike-agent approve apt --bundle <sha256> --action install --action upgrade --action uninstall --action adopt --action release
   ```

   A recipe can have actions that need no root by themselves, such as `adopt` in the `apt` recipe. Approve those as well. They run as root when an apply also has a marked action.

The name is a label for you, such as the recipe's name. Approving again under the same name replaces the earlier bundle and its actions, so the older code loses its approval. A bundle can be approved under one name only. `approve` refuses a digest that another name holds, and says which name. `approve` and `withdraw` fail while another one of them changes the list. Repeat the command then. `handspike-agent approvals` lists what is approved. The list is in `/etc/handspike/approvals.json`. Anyone on the Node can read it and only root can change it.

When a bundle or an action is not approved, a preview shows its steps and a reason with the digest of the code that the Node received, and gives no plan ID. Compare that digest with your own before you approve it. Never approve a digest only because a preview shows it.

## Withdraw an approval

```sh
sudo handspike-agent withdraw apt
```

The next privileged apply of that code is refused, including one reviewed earlier and one [owed](owed.md) to a Node that was away. The attempt ends as `refused` with a reason, and nothing runs. If an earlier result of it was lost, nothing more runs, and it ends with what can still be established about that result, usually `uncertain`. A change that is already running finishes.

To close the path for all recipes, run `systemctl disable --now handspike-privileged.socket` as root. Wait for a running change to end first. Without the socket, a restarted Agent cannot collect its result, and the attempt ends as `uncertain`.

## When the Agent stops during a change

A privileged change does not end with the Agent or its connection, because a package change can restart services. The helper keeps the result of its last change until the next one or a reboot. When the Agent is back, the Hub [asks for that result](owed.md#interrupted-work) before it does anything else on the Node, and waits while the change still runs. Only the helper can say that it has no result, and it then refuses that change if it would start later. So a change never runs beside a new plan. [The time limit](#when-a-change-takes-too-long) bounds this wait.

Start the Agent again with the same options. An Agent without `--inventory-as` cannot ask the helper, so the apply stays owed until an Agent with that option returns.

### When a change takes too long

The [time limit](changes.md#time-limit) of an apply counts from the moment the Agent takes it on. The helper starts nothing after 30 minutes. What this means for a change that already runs depends on the [recipe](changes.md#recipe-interface):

- With `apply`, no further step starts after 30 minutes. The next step is `failed` with that reason, and the ones after it stay `unattempted`.
- With `applyAll`, the recipe learns how long it may still start its native change and must keep to that. The helper cannot see whether it has started.

A step or a native change that has started may go on until 45 minutes. Then the helper asks all programs of the change to stop, ends those that remain after one minute, and reports no result. The attempt is `uncertain`, and a package tool that was stopped can leave unfinished packages.

No other privileged change starts while a program of the last one still runs, however that one ended. It is refused as busy:

- If the recipe ended without a result, the helper waits for the programs that it left, for as long as the change may take.
- If the recipe returned a result, the helper passes it on and ends. A program that the recipe left is then stopped by systemd, within 90 seconds. If that program holds the output of the recipe open, the recipe counts as still running. systemd then ends the change after 46 minutes and 30 seconds, and the result that the recipe returned counts.
- If the helper itself was killed, systemd stops its programs in the same way.
