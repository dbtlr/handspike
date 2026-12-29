# Allow privileged changes on a Node

Some changes need root, such as a system package. Handspike never gives root to the account that runs recipes. Instead, the Node keeps a list of the exact recipe code that may make privileged changes, and of the actions it may be asked for. Only root on that Node can change the list. The Hub cannot.

This needs Linux with systemd. On any other Node a privileged step is always refused.

## How a privileged change runs

A recipe [marks each step that needs root](changes.md#recipe-interface). A preview shows the mark as `"privileged": true`. When a reviewed apply has a marked action, the Agent sends the whole apply to a root helper, and the other steps of that apply run as root too. So every action that such an apply can hold needs approval, marked or not. An apply without a marked action runs under the recipe account, as before. Inventory, previews, [tasks](tasks.md) and the [confirmation](changes.md#exact-review) of a lost result never use the helper.

systemd starts the helper when the Agent connects to a socket that only the Agent's own account can open. Before the helper loads any recipe code it checks that:

- the request is a reviewed apply with at least one marked action
- the SHA-256 of the code it received is in the approval list
- that approval names every action in the request, marked or not
- the socket does not belong to the recipe account
- no other privileged change is running.

It then runs the recipe's planner as root and compares every step with the review, as [every apply does](changes.md#recipe-interface). A difference refuses the whole plan.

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

4. Copy [`handspike-privileged.socket`](../apps/agent/systemd/handspike-privileged.socket) and [`handspike-privileged@.service`](../apps/agent/systemd/handspike-privileged@.service) to `/etc/systemd/system/`. If the Agent's account is not `handspike`, change `SocketUser`. Then run `systemctl daemon-reload` and `systemctl enable --now handspike-privileged.socket` as root.
5. Run the Agent as a service under its own account: `handspike-agent serve --pairing <file> --inventory-as user --inventory-sudo --allow-apply`.

If the recipe account can already become root, for example through its own sudo rule, this isolation protects nothing.

## Approve a bundle

1. On a machine you trust, check out the workspace and review the recipe, its dependencies and the lockfile. Install the dependencies, then print the digest:

   ```sh
   handspike-hub bundle apt --fleet ./fleet --out ./apt.js
   ```

   The answer holds the recipe name, the SHA-256 as `bundle` and the path of the written file. The same sources, installed dependencies and Handspike build give the same digest on another machine. Leave out `--out` to print the digest alone. This command does not need a running Hub.

2. On the Node, approve that digest and each action the recipe may be asked for:

   ```sh
   sudo handspike-agent approve apt --bundle <sha256> --action install --action uninstall
   ```

The name is a label for you, such as the recipe's name. Approving again under the same name replaces the earlier bundle and its actions, so the older code loses its approval. A bundle can be approved under one name only. `approve` refuses a digest that another name holds, and says which name. `handspike-agent approvals` lists what is approved. The list is in `/etc/handspike/approvals.json`. Anyone on the Node can read it and only root can change it.

When a bundle or an action is not approved, a preview shows its steps and a reason with the digest of the code that the Node received, and gives no plan ID. Compare that digest with your own before you approve it. Never approve a digest only because a preview shows it.

## Withdraw an approval

```sh
sudo handspike-agent withdraw apt
```

The next privileged apply of that code is refused, including one reviewed earlier and one [owed](owed.md) to a Node that was away. The attempt ends as `refused` with a reason, and nothing runs. A change that is already running finishes.

To close the path for all recipes, run `systemctl disable --now handspike-privileged.socket` as root. Wait for a running change to end first. Without the socket, a restarted Agent cannot collect its result.

## When the Agent stops during a change

A privileged change does not end with the Agent or its connection, because a package change can restart services. The helper keeps the result of its last change until the next one or a reboot. When the Agent is back, the Hub [asks for that result](owed.md#interrupted-work) before it does anything else on the Node, and waits while the change still runs. The helper stops a change at the same time limit as any other apply, so this wait is bounded.
