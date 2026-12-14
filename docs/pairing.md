# Pair a Node with the Hub

Pairing makes a machine's Agent and CLI known to the Hub, and the Hub known to them. The Agent sends the Hub a pairing request and shows a pairing code. An operator gives that code to the Hub, which approves that one pairing request. [ADR-0053](decisions/0053-an-operator-approves-an-agents-pairing-request.md) sets the rules this page follows.

`node adopt` pairs a machine it adopts by the same exchange and approves the pairing request itself, so an adopted Node needs none of the steps below.

## What you need

- A running Hub that the machine reaches over HTTPS, at a name or address its certificate carries. `handspike-hub serve` issues its certificate for each `--name` it is given. Without `--name`, the certificate names the listen host, unless that is a wildcard address.
- The Agent installed on the machine, inside the Hub's version window, and stopped.
- A shell on the Hub's machine, as the Hub's account.
- A way to read the pairing code from the machine that you trust, such as its own screen or an SSH session whose host key you checked. The code proves the approval to both sides only when it reaches the Hub by a path that no one else can read or change.

The pairing code is a secret until its pairing request is approved, refused, or expired, 15 minutes at most. Whoever reads it in that time can try to pair in the Agent's place. Keep it out of chat messages, tickets and logs.

The Agent and the CLI reach the Hub only over TLS, verified by the Hub's trust anchor. The Hub's own calls to the Agent are another matter: the Hub pushes runs, and makes the status call and the update call, over plain HTTP to the Agent's listener. Only a protected network keeps those calls private, so give `--agent-url` only for an address on such a network.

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

3. On the Hub's machine, approve the pairing request with the code the machine shows:

   ```sh
   handspike-hub node approve node-a --code K7QM-D2XP-0A9R-TNCH --agent-url http://node-a.example.com:7421
   ```

   Give `--agent-url` with the address the Hub reaches the Agent's listener at. Without it, the Hub never calls the Agent and pushes it no run. The command says:

   ```text
   Approved the pairing request of node-a: the Hub accepts its Agent and CLI. The Hub reaches its Agent at http://node-a.example.com:7421. The Agent's pair finishes the pairing when it next reads its pairing request.
   ```

4. On the machine, `pair` checks the Hub's proof, writes the Agent's credential store and the CLI's credential file, and ends:

   ```text
   Paired this Node as node-a with the Hub at https://hub.example.com:7420. The Agent takes the pairing when it next starts.
   ```

5. Start the Agent again, with `handspike-agent service start` for an installed service.

6. On the Hub's machine, run `handspike-hub node list` until the Node shows `ready`.

## Pair without waiting

An Orchestrator, or a script, cannot keep `pair` running while it approves. Give `--no-wait`:

```sh
handspike-agent pair --hub https://hub.example.com:7420 --node node-a --no-wait
```

The command sends the pairing request and exits. Its standard output is a JSON object whose `state` is `pending`, with the pairing code in `code` and the time the pairing request expires in `expires_at`.

Approve the code on the Hub, then run the same `pair` command again, with or without `--no-wait`. It takes up the pairing request it kept, finishes the pairing, and prints a JSON object whose `state` is `paired`.

An Orchestrator holds the code in its transcript until the pairing request ends. Approve it at once.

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

A machine that was rebuilt, or whose credentials may have leaked, sends a new pairing request for an identity the Hub holds as paired. `node approve` refuses it until you give `--replace`:

```sh
handspike-hub node approve node-a --code K7QM-D2XP-0A9R-TNCH --replace --agent-url http://node-a.example.com:7421
```

The approval ends the Node's earlier credentials, and closes its Agent connection by the next check. Until you approve, the Node keeps its earlier pairing.

A revoked Node, and a Node to pair again, need no `--replace`.

## Revoke a Node

```sh
handspike-hub node revoke node-a
```

The Hub refuses the Node's Agent and CLI at once, closes its Agent connection by the next check, and leaves it out of its work. It keeps the Node's recorded state and history, and the Hub's SSH access to it. To bring the Node back, pair it again.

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

Pair each Node again as in [Pair a Node](#pair-a-node), with no `--replace`. A Node's `pair` takes the new anchor. An upgrade that ends the pairings an older Hub made leaves the Nodes in the same state, and they pair again the same way.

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
