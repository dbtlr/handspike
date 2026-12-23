# Pair a Node with the Hub

Pairing makes a machine's Agent and CLI known to the Hub, and the Hub known to them. The Agent sends the Hub a pairing request and shows a pairing code. An operator gives that code to the Hub, which approves that one pairing request.

`node adopt` pairs a machine it adopts by the same exchange and approves the pairing request itself, so an adopted Node needs none of the steps below.

## What you need

- A running Hub that the machine reaches over HTTPS, at a name or address its certificate carries. `handspike-hub serve` issues its certificate for each `--name` it is given. Without `--name`, the certificate names the listen host, unless that is a wildcard address.
- The Agent installed on the machine, inside the Hub's version window, and stopped.
- Access to the Hub commands as the serving account. If the Hub uses a custom database, give each command the same `--database` path. For `node list`, set `checkout` to the Fleet checkout, the folder containing `fleet/hosts`. The Node needs no declaration to pair.
- A way to read the pairing code from the machine that you trust, such as its own screen or an SSH session whose host key you checked. The code proves the approval to both sides only when it reaches the Hub by a path that no one else can read or change.

The pairing code is a secret until its pairing request is approved, refused, or expired, 15 minutes at most. Whoever reads it in that time can try to pair in the Agent's place. Keep it out of chat messages, transcripts, tickets and logs. Choose who approves and how to carry the code before starting. The [operator skill](../.agents/skills/handspike-operator/SKILL.md#optional-private-handoff) gives one example.

The Agent and the CLI reach the Hub only over TLS, verified by the Hub's trust anchor. After approval, the Agent opens its Agent connection to the Hub, and the Hub presents its Hub credential there. Every call the Hub makes to the Agent travels over that connection: runs, the status call, the inventory refresh, and the update call. A Node needs only a route out to the Hub. The Hub keeps no address for an Agent and never calls the Agent's listener, which serves only health, on the loopback address.

## Pair a Node

1. On the machine, stop the Agent. When it runs as an installed service, stop the service:

   ```sh
   handspike-agent service stop
   ```

   On macOS, a LaunchDaemon needs root to stop.

2. As the account the Agent runs as, never as root, send the pairing request:

   ```sh
   handspike-agent pair --hub https://hub.example.com:7420 --node node-a
   ```

   The command takes the Hub's trust anchor, sends the pairing request, and shows the code:

   ```text
   Pairing code for node-a: K7QM-D2XP-0A9R-TNCH. It lasts until 2026-12-14T10:15:00.000Z. On the Hub, run: handspike-hub node approve node-a --code K7QM-D2XP-0A9R-TNCH
   ```

   It then waits for the approval. Leave it running.

3. On the Hub's machine, run `handspike-hub node requests`. Check the Node name, timing and existing pairing. The Hub lists no code. The code from the intended machine selects the exact request. Stop on a mismatch.

   Approve that request. For example, in a private Bash session with tracing off, read the code without echoing it or putting its value in shell history. The code still appears in the process arguments. A refused approval can leave it valid.

   ```sh
   (IFS= read -r -s -p 'Pairing code: ' code && handspike-hub node approve node-a --code "$code")
   ```

   The command says:

   ```text
   Approved the pairing request of node-a: the Hub accepts its Agent and CLI. The Agent's pair finishes the pairing when it next reads its pairing request.
   ```

4. On the machine, `pair` checks the Hub's proof, writes the Agent's credential store and the CLI's credential file, and ends:

   ```text
   Paired this Node as node-a with the Hub at https://hub.example.com:7420. The Agent takes the pairing when it next starts.
   ```

5. Start the Agent again, with `handspike-agent service start` for an installed service.

6. On the Hub's machine, run `handspike-hub node list --fleet "$checkout"` until the Node shows `ready`. The Node is ready once its Agent has reported under the pairing and its Agent connection is open for calls.

## Pair without waiting

To let the command exit while the request is pending, give `--no-wait`. Capture standard output privately.

```sh
handspike-agent pair --hub https://hub.example.com:7420 --node node-a --no-wait
```

The command sends the pairing request and exits. Its standard output is a JSON object whose `state` is `pending`, with the pairing code in `code` and the time the pairing request expires in `expires_at`.

Approve the code on the Hub, then run the same `pair` command again, with or without `--no-wait`. It takes up the pairing request it kept, finishes the pairing, and prints a JSON object whose `state` is `paired`.

If the first command already returned `paired`, it finished an earlier approval. Skip the approval and start the Agent.

## Read the states in `node list`

`node list` shows each identity's state, and whether a pending pairing request names it.

| State | JSON `state` | What the Hub holds |
|---|---|---|
| pending | `pending` | Only a pending pairing request, with no pairing and no history |
| paired | `paired` | An approved pairing whose Agent has not reported under it yet |
| reported | `reported` | A report under this pairing, and no Agent connection that answered the Hub's probe |
| ready | `ready` | A report under this pairing, and an open Agent connection that answered the Hub's probe |
| to pair again | `pair-again` | A Node whose Hub credential the Hub no longer holds, after a store reset or an upgrade |
| revoked | `revoked` | A Node an operator revoked |
| unpaired | `unpaired` | Nothing: the Fleet configuration declares the identity, and nothing has paired it |

`node list` reads what the Hub last recorded. When the Hub is not running, a Node can still show `ready` although no connection is open, because a Hub that ends without closing its connections leaves them recorded as open until the next one starts. Check first that the Hub runs.

A Node whose Agent starts at its account's next login stays `paired` until that first report. Do not pair it again for that.

## Refuse a pairing request you did not expect

Anyone who reaches the Hub can send a pairing request. A pairing request grants nothing, and it expires after 15 minutes. List the pending ones:

```sh
handspike-hub node requests
```

Each line names a number, the Node identity, when the pairing request arrived and expires, and what the Hub holds under that identity. To refuse one by its number:

```sh
handspike-hub node refuse 3
```

The Hub keeps at most 4 pending pairing requests for one Node identity and 64 in all. While either limit is full, `pair` fails and asks you to refuse the ones you do not recognize, or to wait until they expire.

## Replace a pairing

A machine that was rebuilt, or whose credentials may have leaked, sends a new pairing request for an identity the Hub holds as paired. `node approve` refuses it until you give `--replace`. Verify the replacement first. In the same private Bash setting as above, run the following command.

```sh
(IFS= read -r -s -p 'Pairing code: ' code && handspike-hub node approve node-a --code "$code" --replace)
```

The approval ends the Node's earlier credentials, and closes its Agent connection by the next check. A request that the Hub had let in under them, and whose body still arrives, gets 401 and changes nothing. Until you approve, the Node keeps its earlier pairing.

A revoked Node, and a Node to pair again, need no `--replace`.

Once the new Agent has reported, plan the Node and apply what it needs. Until that report, the Hub makes no plan for the Node.

`node adopt` refuses a Node with a network hold, unless an earlier adoption of that Node did not finish. To pair such a Node again, use `pair` and `node approve`, or revoke it first.

## Revoke a Node

```sh
handspike-hub node revoke node-a
```

The Hub refuses the Node's Agent and CLI at once, closes its Agent connection by the next check, and leaves it out of its work. It keeps the Node's recorded state and history, and the Hub's SSH access to it. To bring the Node back, pair it again.

**Revocation does not reach the machine.** The Agent there goes on with the automatic package upgrades it was given, and installed jobs go on running, but the Hub no longer hears of them. The same holds for a machine whose name a new pairing gave to another one. To retire a machine that you can reach, first withdraw its automatic upgrades and [its jobs](scheduled-jobs.md#withdraw-a-job), apply, and then revoke it. When you must revoke at once, also do this on the machine:

1. Remove the Agent's service. As the managed account, run `handspike-agent service uninstall`. For a LaunchDaemon on macOS, run it as root with the full path of the binary. `service stop` is not enough: the Agent starts again at the next boot or login.
2. Stop the jobs. Delete the file `enabled` of each one, as the managed account:

   ```sh
   rm ~/.local/state/handspike/jobs/*/enabled
   ```

   System schedules need sudo. On Linux:

   ```sh
   sudo sh -c 'rm /var/lib/handspike-jobs/*/enabled'
   ```

   On macOS:

   ```sh
   sudo sh -c 'rm /var/db/handspike-jobs/*/enabled'
   ```

   An error that no file matches means that there are no such jobs. The scheduler entries stay, but they start no command. A command that is already running finishes.

## What a new pairing or a revocation sets aside

A Node's name can pass to a new machine, and leaked credentials can be used by someone else. So the Hub sends nothing by itself that the earlier pairing was owed. This holds for `node approve`, with or without `--replace`, for a `node adopt` that pairs the machine again, and for `node revoke`. Each command prints what it set aside, and `node activity` keeps it under the subject `pairing`.

| Made under the earlier pairing | What the Hub does with it |
|---|---|
| Work that an apply still owed the Node | The Node is no longer behind. The Hub sends nothing until you apply. |
| A run that had not ended | The run is recorded as lost or withdrawn. The outcome of an operation that was at work is unknown, so check the Node. |
| A [procedure](procedures.md) or a rollback that is running, with the Node among its Nodes | It stops, also for its other Nodes, before it sends anything more. [What the other Nodes do](procedures.md#what-stops-a-procedure) depends on the stage. |
| What a procedure did on the Node | It is kept. A rollback, or a run that continues a stopped attempt, starts only once you [say whether the Node is still the same machine](procedures.md#when-a-node-was-paired-again-since). |
| A [last stage](procedures.md#how-a-rollout-stage-runs) that finished without the Node | `procedure status` keeps it, and says that the Node missed the stage. The Hub sends it nothing until you apply. |
| A network hold | The Hub drops it. When the machine is the same, its Agent still holds, and names the hold in its next report. The Hub then takes it up, and you [recover it](network-recovery.md#recover-a-hold-the-hub-did-not-record) before you apply. |
| An Agent update that failed or never came back, and needs for sudo that earlier runs found | The Hub forgets them, and finds them again if they still hold. It starts no update by itself before the new Agent's first report, unless `node adopt` paired the machine. |
| The inventory | It goes with the pairing. The new Agent sends its own. |

The Hub keeps these for the Node's name: its activity and the records of its runs, what the stages of procedures released for it, and the SSH routes to it. Until the new Agent reports, `state` and `node list` show the earlier machine's last report, captures and drift.

### When an adopted Node becomes a new machine

The SSH route that `node adopt` recorded stays with the Node's name, and no command changes it yet. `node adopt` refuses another address.

- **At the same address**, the new machine has other host keys, so the Hub's login fails.
- **At another address**, the route still leads to the old machine. The Hub can log in there while that machine is up and accepts the Hub's key. It replaces no program there, because the old machine cannot prove the new pairing.

**Approve no network change on such a Node.** That covers a step or a package with `changesNetwork: true`, and a VPN or firewall package that the Hub marks itself. The [connection check](network-recovery.md) after the change needs the adopted login, which cannot prove the new pairing. The Node would stay held, and `node verify-network` could not clear the hold.

The same holds for a Node with an SSH route approved by [`node access`](server-access.md), when the new machine has another address or other host keys. That route stays with the Node's name too, and `node access` refuses a changed one.

## When `pair` ends without a pairing

`pair` keeps its pairing request in the Agent's state folder until the pairing request is approved or has ended, so running it again takes up the same pairing request.

| `pair` says | What to do |
|---|---|
| Another Agent is already running with the state folder … | Stop the Agent, then run `pair` again. |
| An operator refused the pairing request on the Hub. | Run `pair` again for a new code, if the pairing is wanted. |
| The pairing request expired before an operator approved it on the Hub. | Run `pair` again, and approve the new code within 15 minutes. |
| No operator approved the pairing request for node-a within its 15 minutes by this machine's clock, so pair stopped waiting. | Run `pair` again. It reads the pairing request on the Hub, and starts a new one once the Hub has ended it. |
| The Hub holds no such pairing request: … | Run `pair` again for a new pairing request. |
| The Hub at … could not be reached or verified by its trust anchor … | Check that the Hub serves at that origin, under a name its certificate carries, and that the machine reaches it. Run `pair` again before the time the message names to take up the same pairing request. After that time, `pair` starts a new one. |
| The Hub at … does not accept this Agent's version … | Install an Agent build inside the Hub's version window, then run `pair` again. |
| The Hub at … holds as many pending pairing requests as it keeps. | Refuse the pairing requests you do not recognize, or wait until they expire, then run `pair` again. |
| The Hub at … answered that the pairing request was approved, but with a proof the pairing code does not make … | Something other than the Hub you approved on may have answered. Check the origin and the network path, then run `pair` again. The Node stays unpaired. |
| The Hub at … served a trust anchor that is not a certificate authority's certificate … | Check that the origin names a handspike Hub. |

## Pair again after a store reset

`handspike-hub store reset` removes the trust anchor with the rest of the store, and the Hub makes a new one when it next serves. Every Agent and CLI then refuses the Hub, and `node list` shows every Node as `to pair again`. The CLI says that the Hub could not be reached or verified.

The reset alone does not end the old Agent and CLI credentials on the Hub. The Hub accepts them until you pair the Node again or [revoke it](#revoke-a-node). A program that does not check the Hub's certificate can still use them to report as the Node, to read its state and, with the `apply` grant, to ask for an apply. The Hub pushes nothing to such a Node. When credentials may have leaked, revoke the Node at once.

Pair each Node again as in [Pair a Node](#pair-a-node), with no `--replace`. The new pairing [sets aside the same work](#what-a-new-pairing-or-a-revocation-sets-aside) as a replacement. The reset itself sets none of it aside. A Node's `pair` takes the new anchor. An upgrade that ends the pairings an older Hub made leaves the Nodes in the same state, and they pair again the same way.

## What each `node approve` refusal means

`node approve` never prints the code.

| Message | Cause | What to do |
|---|---|---|
| The --code value is not a pairing code … | The value is not four groups of four letters and digits | Copy the code the Agent shows again. |
| No pairing request the Hub holds for node-a was made with this pairing code … | A wrong code or Node identity, or the pairing request never reached this Hub. The code is not recorded | Check both against what the Agent shows, and that the Agent was given this Hub's origin. |
| node-a is paired, so approving this pairing request would replace its pairing … | The identity is paired and `--replace` was not given. The code is not spent | Give the same command again with `--replace`, if the replacement is wanted. |
| The pairing code was given to the Hub before, so it is spent and approves nothing. | `node approve` was given this code before, and it matched a pairing request then | Run the Agent's `pair` again, and give the Hub the new code. |
| The pairing code made a pairing request for node-a that has ended … | The pairing request expired or was refused. The code is now spent | Run the Agent's `pair` again, and give the Hub the new code. |
| The pairing code made more than one pairing request for node-a … | Another party read the code and sent a pairing request with it. The Hub refused them all, and the code is spent | Find how the code was read. Run the Agent's `pair` again, and keep the new code from anyone else. |
