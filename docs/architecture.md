# The connection boundary

## Start clean

Use one private state directory per Hub, owned by the serving account. The operator supplies an empty or new directory at first start and reuses it for that Hub. A second serving process must not take it over. No old database, configuration or credential is imported, converted or erased.

## Pair one machine

The Hub operator runs `handspike-hub pair <node> --state <dir>` after starting the Hub. Names are lowercase DNS labels. A successful command creates a private, persistent pairing file in the Hub directory and prints its path. Never overwrite an existing pairing. Copy that file privately to the intended machine and keep the original in place. The Hub reads it at every start. Possession allows an Agent to speak for that Node. This handoff requires an operator who already has access to both machines.

The Agent runs `handspike-agent serve --pairing <file>` in the foreground. It opens an outbound TLS connection to the Hub named in the file and verifies the Hub against the supplied trust anchor and host name. The Hub checks the Node credential before accepting the connection. Agent credentials grant no operator access. Keep secrets out of arguments, status and diagnostics. Neither service requires an SSH listener or a particular account name.

## Read status

Run `handspike-hub serve --state <dir> [--listen host:port]` in the foreground. The default is `127.0.0.1:7420`. Use a concrete reachable address and a stable port for remote Nodes. Pairings refer to that endpoint. On the Hub machine `handspike status --state <dir>` asks the running Hub for a JSON array of all registered Nodes. An empty directory of Nodes gives `[]`. The operator credential in the private Hub directory authorizes pairing, status, inventory, plan, apply, run, cancel, findings and history. These commands require the running Hub. The [access commands](#manage-device-access) and [sessions](#open-a-session) do not use it. It refuses callers without that credential, including Agents.

Each row holds `node`, `status` and `lastSeen`. Until the first authenticated heartbeat is recorded, status stays `unreported` and the time is null, even if a socket opened and closed. After an authenticated heartbeat on the current connection, status is `connected` and the time is a UTC timestamp. Further heartbeats refresh it. After the connection closes or times out, status is `disconnected` with the last recorded time. A previous socket cannot change the new connection’s status. A process restart preserves the record but cannot establish liveness. The Agent retries lost connections without a new pairing.

Prove this with isolated state, loopback TLS and the operator interface. Exercise first contact, rejected credentials, lost connections and restart. The disposable VM rig can run the built programs. Its lifecycle commands and tests must work without importing product code. The product never depends on the rig.

## Read inventory over the paired connection

The operator can request a [named inventory](inventory.md) from a trusted fleet workspace. Pairing authorizes heartbeats only. Each Agent must opt in locally and choose the execution account. The Agent announces local permission first. The Hub bundles without evaluating the recipe and sends the bundle and selected inputs, identified by their revision, only to a matching opted-in Node. The Agent runs that trusted code separately from its connection loop. Only a matching reply on the same connection contributes evidence. The Hub persists dated public results and retains the latest attempt and last complete reading across failures and restarts. A cached query runs no task.

## Apply a reviewed change

The [change interface](changes.md) extends the trusted recipe connection. The operator previews selected installations and authorizes a saved plan for one Node. For a Node that is away the operator authorizes matching the workspace as it stands when the Node returns, or for a handback only releasing what the workspace then no longer selects. A recipe that requires exact review allows neither. For plan and apply the Node receives every configured group input for that recipe to validate, including on withdrawal. Only matching groups affect selection. A separate local opt-in permits apply under the chosen account. The Hub owns plan identity, delivery, durable attempt history and the last verified recipe state per item. A Node runs the recipe's planner and verifies each action. When a native tool carries out several actions as one transaction, the recipe compares what the tool will really do with the review at the last moment before it acts, and reports each action by itself. The recipe owns selection semantics, drift, native commands and the meaning of removal. Before any action the Hub rechecks the revision, inputs and managed baseline, and the Node rechecks observed state. Refuse a changed reviewed plan in full. Work owed to a returning Node starts from a new plan there, unless the recipe requires exact review. Missing or invalid configuration, a missing recipe or a failed observation authorizes no changes. Preserve the managed records. Inventory remains observational.

## Allow a privileged change

Recipes run under an ordinary account, and that account never gets root. A Node can let exact recipe code [make privileged changes](privileged.md). Root on the Node approves the digest of the whole bundle, with its dependencies, the actions it may be asked for, and by name each task that may ask for them without a review. A recipe name, a revision from the Hub or a grant to a shared account approves nothing. Anything the Hub sends can only be compared with that approval, never change it.

Two kinds of work take this path, also when they were owed: a reviewed apply that shows a marked step, and a marked action of a [task](#run-a-named-task) that root approved by name. An action of such an apply that the review did not show needs a new review. A task has no review, so an approval of actions alone never lets a task use them. The Agent runs under an account of its own and passes the work to a root helper that no other ordinary account can reach. The helper checks the code it received before it loads any of it. For an apply it plans again as root before it acts. For a task the recipe checks every part of the item again as root, because the item comes from the recipe account. Inventory, previews, task planning and inspections never run as root. Without a matching approval nothing runs as root, and the plan, the attempt or the run says why. Inputs are not code, so a change to them needs no new approval. An apply needs a new review for it, and an approved task uses the current inputs without one.

Approved code is trusted with root, and the Agent's account is trusted to pass on the review and the request of a task. The core knows no action by name. A privileged change outlives the Agent and its connection, and its result is collected before other work starts.

## Run a named task

A [recipe task](tasks.md) changes or inspects items already on a Node, without a reviewed plan. It never changes which items are managed. The recipe decides which items are eligible. An operator request authorizes one run. A schedule in a valid workspace is standing authority for the tasks it names. Every Node opts in to actions locally, and separately to scheduled work. An action that needs root also needs the [approval of its task](#allow-a-privileged-change) on the Node. Only a reviewed plan can bring an item under management or end that management, so the Hub rejects a task result that would do either.

The Hub owns the clock, run identity, delivery and one history for every trigger. The recipe owns what a task does and how a result is verified. The Hub saves a run before dispatch and each verified result before the next action. Work may wait for the Hub to finish other work. A schedule that was missed runs once, not once per missed time. A finding stays until a check examines its subject again and no longer reports it.

## Finish what was asked

A request is authority until it is done or withdrawn. The Hub saves an apply or a run before it acts, and [owes](owed.md) the rest to each Node that is away or was interrupted. Work starts when the Node returns, without another approval, and follows the workspace as it stands then. Under exact review it runs as approved or ends. A privileged apply runs only as reviewed, and a privileged task only while the Node approves it. Never act from a saved copy of configuration, and never treat missing or invalid configuration as a removal.

Before repeating anything, establish what already happened. The Agent keeps the result of its last action until a newer action replaces it. If that is lost, only a new plan on the Node decides what is left, and under exact review the approved steps must agree with it. Stop after a second lost result, and report what remains unknown. The Hub records requests, Nodes, items and results. It never replays recipe code.

A recipe whose native tool can turn one request into a different change may require [exact review](changes.md#exact-review). Its approved steps are then the whole authority of a change, for as long as the change is owed. Without a reviewed plan there is no authority, so an absent Node cannot be asked to follow the workspace. The Hub keeps the approved steps and the evidence of what was done. The recipe says which approved steps the Node already shows as done, and what is left. The Hub sends what is left only when it equals the approved steps that remain. Anything else needs a new review. A state that the recipe confirms after the workspace changed is evidence, and does not change what is managed. The recipe declares this, never the workspace, so that leaving out a setting cannot widen what an approval allows. Tasks keep their own authority.

## Manage device access

The CLI changes [which devices can log in](access.md) to a Node over the operator's own SSH connection from the Hub machine. This path never runs through the Hub service, the Agent or a recipe, so access can be repaired when they are down and none of them gains power over who can log in. The operator's existing login, the machine's sudo rules and a host key already in `known_hosts` grant all of its authority. Never accept a new host key, add a sudo rule or keep a password.

Act as the account being changed, never as root. Add only approved keys and remove only keys on record, on accounts that already exist and after a reviewed plan. A missing or invalid declaration authorizes no removal. A key on record belongs to one machine and account. When either no longer matches the record, stop and let the operator say whether it is the same one. Never decide that for them. Keep the first connection open until every login this machine can make has been tested, and put the previous file back if a surviving login breaks. Report a login as working only when it was observed. Pairing, status and recipes never depend on SSH access.

## Open a session

`handspike ssh` opens an [SSH session](access.md#open-a-session) or runs one command on a Node from the Hub machine, so a person or an agent can repair what Handspike cannot. Like device access, it never runs through the Hub service, the Agent or a recipe, uses only the operator's own SSH credentials and trusts only a host key already in `known_hosts`. Log in only to an account that the declaration lists for logins. Never guess an account, elevate or accept a host key on the operator's behalf.

A session is outside managed work. Nothing done in one becomes desired state, evidence about the Node or a reason to run anything, and Handspike never repeats its command. Keep a private record that a session took place, never what was run or printed. A record that cannot be written does not stop a repair.
