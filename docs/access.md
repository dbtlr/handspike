# Manage which devices can log in, and open a session

Name the accounts on a Node that accept SSH logins and the devices approved for each. Preview the difference, then apply it. Handspike adds and removes public keys on accounts that already exist. It never creates an account, changes sudo rules, changes Remote Login or handles a device's private key. [Open a session](#open-a-session) with the logins you declared.

```sh
handspike access plan --state ./hub --fleet ./fleet --node node-b
handspike access apply --state ./hub --fleet ./fleet --plan <id>
```

Run both on the Hub machine. They open an SSH connection from the CLI, so they work while the Hub service or the Node's Agent is stopped, and on a machine that was never paired. A plan that finds [another machine or account](#answer-for-a-changed-machine-or-account) than the one on record stops and asks. `--state` names an existing private Hub directory. No command on this page is offered over MCP.

## Declare devices and accounts

```json
{
  "devices": {
    "hub": "ssh-ed25519 AAAA...",
    "laptop": "ssh-ed25519 AAAA..."
  },
  "nodes": {
    "node-b": {
      "os": "linux",
      "tags": [],
      "account": "dev",
      "ssh": {
        "address": "node-b.example.com",
        "connectAs": "ops",
        "default": "dev",
        "accounts": { "ops": ["hub"], "dev": ["hub", "laptop"] }
      }
    }
  },
  "recipes": {}
}
```

- `devices` maps a device name, a lowercase DNS label, to one public key: its type and base64 data, with an optional comment that is ignored. Reject options, certificates, private keys, malformed data and two names for one key.
- `address` is a host name, an address or a host alias from the operator's SSH configuration. Set a port or a jump host there.
- `connectAs` is the starting login, which the operator can already use. It needs no entry in `accounts`. If it was never listed there, its keys are never changed. Dropping it after it was listed withdraws its devices, as for any other account.
- `default` is the account a login uses when none is named. It must appear in `accounts`. `handspike ssh` logs in to it. The access commands show it and do not act on it.
- `accounts` maps each login account to its approved devices. An empty list approves none. `handspike ssh` opens only these accounts.

`account` keeps its meaning, the account that runs recipes. It has no effect on logins. `devices` and `ssh` are optional and have no effect on recipes, inventory or their revisions. `access plan` and `access apply` reject an unknown device, an unknown field inside either part and `root`. Each side ignores the content of the other's part: a mistake in `devices` fails only those two, a mistake in a Node's `ssh` part also stops sessions on that Node, and a mistake in `recipes` stops neither.

## Reach the machine

Use the operator's own `ssh` program, OpenSSH 8.7 or later, with their configuration, agent and `known_hosts`. No setting in that configuration can replace, skip or detach what these commands run on the Node, or cut off its input, and their connection to the Node closes when they end. When a second Ctrl-C ends a command at once, the connection that commands run over closes at once too. A connection that only reads the host key or tests a login can then last a little longer if the Node is silent, but nothing can use it. SSH may ask the operator for a password or passphrase on the terminal when it opens the first connection. Require a host key that `known_hosts` already trusts, itself or through a certificate authority, whatever the SSH configuration says. An unknown or changed key ends the command before any login, password or change is sent. The message says how to check the key and never offers to accept it. A jump host has its own connection, which follows your SSH settings, may ask about the jump host's key and can outlast the command.

When the connection cannot be opened, the message says what to check and gives the last reason that SSH logged and that is safe to show. That reason never holds a password or the data of a key, private or public. It can name a key file. For a mistake in your SSH settings it gives the file and line only. The Node's own words and commands from your settings are left out, so the message can give an earlier reason or none. It gives none when SSH was stopped.

Before going further, confirm that the login is the starting login and that the system matches `os`.

The starting login changes its own key file directly. For any other account it runs `sudo` to act as that account, never as root. The sudo rules on the machine decide whether it may. If sudo needs a password, pass `--sudo-password-stdin` and supply it as the first line of standard input:

```sh
handspike access plan --state ./hub --fleet ./fleet --node node-b --sudo-password-stdin < password-file
```

Send the password only in answer to sudo's own prompt, so that a machine that does not ask never receives it. Send it once per prompt expected and stop after a refusal. Keep it in memory for that one command. It never appears in an argument, the environment, output, an error or a saved file, on either machine.

## Read a plan

A plan changes nothing on the Node. It compares the declaration, the keys Handspike manages and the account's `~/.ssh/authorized_keys`.

| Action | When |
| --- | --- |
| `add` | The device is approved and its key is not in the file, including when a managed key went missing. |
| `manage` | The device is approved and its key is already in the file but not managed. Management starts and the file stays as it is. |
| `remove` | The key is managed or possibly installed, in the file and no longer approved. |
| `forget` | The key is managed or possibly installed, gone from the file and no longer approved. |
| `null` | The key is approved, managed and in the file. |

A key is possibly installed when an earlier `add` ended without proof either way. Withdrawing its device still offers to remove it.

A key is identified by its type and data, so a device given a new key gets an `add` and a `remove`. Dropping an account from `accounts` withdraws approval from all its devices. Dropping the `ssh` block or the Node does not: the plan fails and asks for the definition back, and the managed keys stay on record. To retire a Node's access, leave the block and empty the lists. If the machine is gone, [forget it](#forget-a-machine-that-is-gone).

Keys that are not approved, managed or possibly installed are listed as unmanaged with their type, fingerprint and comment. Handspike never changes them. A line it cannot read, or one that names a certificate authority, is also unmanaged and kept byte for byte.

An account is blocked, with a reason, when it does not exist, its user ID is 0, sudo refuses, its file cannot be read or is larger than 1 MiB, or `.ssh` or the key file is a symbolic link or not a regular directory and file. A blocked account has no steps, nothing changes on it and its managed keys stay on record, unless a [`reset`](#answer-for-a-changed-machine-or-account) for a different host key clears them. Other accounts can still go ahead.

A plan warns when:

- a removal leaves an account with no keys, or only keys refused at their last login test;
- a removal takes the key that the starting login is using;
- a removal takes a device's old key while its new key was refused or gave no answer at its last login test, or cannot be tested from this machine;
- the home directory or `.ssh` can be written by others, so SSH normally ignores the keys;
- the key file can be written by others, so SSH normally ignores it now, and the next write makes every key in it usable, including the unmanaged ones;
- a [`reset`](#answer-for-a-changed-machine-or-account) took the keys of an account that cannot be read off the record;
- Remote Login on macOS does not admit the account, which refuses the login even with a correct key, or the check gave no clear answer. On a Mac, no such warning means the account is admitted.

Approving a plan accepts its warnings.

## Answer for a changed machine or account

The keys on record belong to one machine and to one account on it. Handspike saves which: the host key the machine presented, and the user ID and home directory of each account with keys on record. A Node's name can come to mean another machine, and an account can be deleted and created again under its old name. A key on record may then have been put there by someone else, and must not be offered for removal as if Handspike had installed it.

Every plan reads the machine and all its accounts, with the sudo password if you supply one, and compares them with the record. When a host key, user ID or home directory differs, the plan stops. The command fails, and its message names each difference with the value on record and the value found, and gives both answers. It issues no plan ID and changes neither the keys on record nor the Node. Compare the values with what you know of the machine, then plan again with one answer:

```sh
handspike access plan --state ./hub --fleet ./fleet --node node-b --record keep
handspike access plan --state ./hub --fleet ./fleet --node node-b --record reset
```

- `keep` says that it is the same machine and account, for example after its host key was renewed. The keys stay on record under the new values, so a withdrawn device is still offered for removal. One machine can have several host keys, and a new entry in `known_hosts` can change which of them SSH uses. That is the same machine too. A machine that presents a host certificate is known by the key in it and not by the authority that signed it, so a certificate renewed for the same key changes nothing.
- `reset` says that it is a new one. The keys it affects leave the record: those of every account when the host key differs, and otherwise those of each account that differs. The records of the other accounts stay. The plan that follows still shows each account whose keys left the record, also one that `accounts` no longer lists. An approved key that is already in the file gets `manage`, and every other key there is listed as unmanaged and never offered for removal.

One answer covers every difference in the message. When it is right for only some of them, answer `reset`, and remove by hand any key of a withdrawn device that is then listed as unmanaged.

An answer covers exactly the differences that the last stopped plan reported. If the plan now finds more, fewer or other ones, it stops again and asks about those instead, and the keys on record and the Node stay as they were. Leaving out the sudo password can have that effect, because an account that it blocks is not compared. A plan that finds no difference in what it can read ends the question, and an answer given with it is refused. An answer is used once, takes effect together with the plan that it leads to, and is never remembered for a later difference.

- A record made before Handspike saved these values names no machine or account. Each missing value counts as a difference, so the first plan asks once, about the machine and every account it can read.
- A blocked account cannot be compared. Its keys stay on record, and a plan compares it once it can be read. A `reset` for a different host key clears its keys too, because they were on another machine. The plan that follows cannot list them as unmanaged, so it warns on that account and names their devices.
- An account without keys on record has nothing to compare, and neither has a Node without any.
- An apply compares too, and is `stale` when it finds a difference. It cannot compare an account that is blocked, and changes nothing on it.

## Forget a machine that is gone

```sh
handspike access forget --state ./hub --node node-b
```

Clear everything the access commands hold for one Node: its keys on record, the machine and accounts they belong to, any differences waiting for an answer, its plan and its last attempt. The command opens no connection and does not read `fleet.json`, so it works when the machine no longer answers or its definition is gone. It refuses a Node for which the Hub directory holds none of these.

The command says that nothing changed on the machine. The result lists the keys that were on record. If there were any, the message adds that they may still be installed there and still work. If the machine is still in use, withdraw its devices with a plan instead. After `forget`, the next plan for that name is a first one.

## Apply a plan

A plan with something to do carries a single-use ID. It authorizes those steps on that Node. A newer plan for the Node replaces it. Before the first change, apply reads the declaration and every account again. If the machine presents a different host key than it did for the plan, the attempt is `stale` before a password or a key is offered to it. A machine that presents the planned key without proving that it holds it is offered neither. If it then presents another trusted key, the attempt is `stale` too. If it only ever presents the planned key, the command fails with SSH's reason, an incorrect signature, and the plan can still be used. If the declaration, managed keys, key files, blocked accounts, warnings, or the user ID or home directory of an account differ from the plan, the attempt is also `stale`. So it is when the machine or an account differs from the record. A stale attempt changes nothing.

One access command runs at a time per Hub directory. The attempt is saved as `uncertain` before the first change, with every key to be added on record as possibly installed. An interrupted run therefore never leaves a usable ID, a missing attempt or a key that Handspike no longer offers to remove.

1. Keep the first connection open until the end.
2. Test the logins that must survive. These are the logins to each account about to change, using any key that is in its file, is not being removed and can be used by SSH on this machine without a prompt.
3. Take the `forget` and `manage` steps, which write nothing on the Node. For `manage`, test the login if this machine can use the key.
4. Make every addition, one account at a time, then every removal, with the starting login's own account last.
5. After each write, read the file back and repeat the tests for that account. Also test each added key that this machine can use.

Each write replaces the file as a whole with mode 0600, and only if it still holds the content just read. A missing `.ssh` is created with mode 0700. If the file has changed or the write is refused, the steps of that write are `failed`, the file stays as it was and the run stops. Another program that writes the file at the same instant can still lose its change.

If a login that worked before no longer works, retry it briefly. If it still fails, put the previous file back over the open connection with its previous mode, or remove the file if there was none. Confirm the result and stop. The steps of that write are `undone`. If the file cannot be put back or holds something other than what was written, they are `uncertain`.

One Ctrl-C gives apply up to five minutes to finish the change it is making, with its tests and, if a login broke, the way back. A second one, or the end of that time, ends it at once. The tests that are left and the way back may then not happen, and the attempt stays `uncertain`. The connection is closed, so if that change broke the only login, you need another way in, such as the machine's console.

If the login with an added or newly managed key is refused or gives no answer, keep the key, report it and stop before the next write. A replacement key that this machine can test and that does not work therefore never costs the old one in the same attempt. A later plan that would remove the old key carries the warning above. A replacement that this machine cannot test does not hold the removal, and the plan says so.

If the connection is lost, the steps of the write in progress are `uncertain` and later steps are `unattempted`. Reach the machine through another login or its console, then plan again.

## Read the result

```ts
type Step = {
  account: string
  device: string
  fingerprint: string
  action: 'add' | 'manage' | 'remove' | 'forget' | null
}
type Plan = {
  kind: 'plan'
  node: string
  at: string
  address: string
  hostKey: string
  connectAs: string
  default: string
  planId: string | null
  accounts: {
    account: string
    blocked: string | null
    warnings: string[]
    steps: Step[]
    unmanaged: { type: string | null; fingerprint: string | null; comment: string }[]
  }[]
  last: Attempt | null
}
type Attempt = {
  kind: 'apply'
  node: string
  planId: string
  at: string
  outcome: 'verified' | 'partial' | 'failed' | 'uncertain' | 'stale'
  reason?: string
  blocked: { account: string; reason: string }[]
  steps: (Step & {
    outcome: 'verified' | 'undone' | 'failed' | 'uncertain' | 'unattempted'
    login: 'works' | 'refused' | 'no-answer' | 'not-tested' | null
  })[]
}
type Forgotten = {
  kind: 'forget'
  node: string
  at: string
  keys: {
    account: string
    device: string
    fingerprint: string
    state: 'managed' | 'possible'
  }[]
}
```

A step is `verified` when the file, read back, holds the intended keys. For `manage` and `forget` the file read at the start of the apply decides. A step is `failed` when it verifiably did not happen. A null action is always `unattempted` and does not count towards the outcome of the attempt.

`login` is separate evidence. It is `works` only after a fresh login, over a new connection, that used this device's key. It is `refused` when the machine rejected the key and `no-answer` when the test ended without a decision, such as a timeout. It is `not-tested` when this machine cannot use the key, which is the normal answer for another device. The key is installed and nothing more is claimed. It is null for a removal, a `forget` and a step that is not `verified`.

An attempt is `verified` when every action is verified, every login test passed and no account was blocked. An account that its plan showed only because a `reset` cleared its keys takes no part in the attempt. It is `partial` when some actions were verified but any of that is untrue, and `failed` when none was verified and the state is known. Any uncertain step makes the attempt `uncertain`. `blocked` names each account that was left out and why. A plan shows the last attempt for its Node. `Forgotten` lists the keys that `access forget` took off the record, with `possible` for a possibly installed one.

The Hub directory holds the managed and possibly installed keys with their last login result, the machine and accounts they belong to, any differences waiting for an answer, the latest plan and the last attempt per Node in a private file. Only a verified step, a `reset` or `access forget` changes what is managed. A possibly installed key becomes managed when its `add` or a later `manage` is verified, and leaves the record when its `add` is `failed`, `undone` or `unattempted`, or like a managed one after a verified `remove` or `forget`, a `reset` or `access forget`. The file holds public keys and device names, never a password or the comment of an unmanaged key.

## Open a session

```sh
handspike ssh node-b --state ./hub --fleet ./fleet
handspike ssh node-b --user ops --state ./hub --fleet ./fleet -- systemctl status caddy
```

Open an interactive session on a Node, or run one command there. Run it on the Hub machine. `--state` names an existing private Hub directory, as for the access commands, and anything else is refused before any connection. The command uses this machine's own `ssh`, OpenSSH 8.7 or later, with its keys and configuration. It works while the Hub service or the Node's Agent is stopped and on a machine that was never paired. Anyone who can use those keys can also run `ssh` directly, so the rules here prevent mistakes and are not a security boundary.

The login is the Node's `default`, or the account that `--user` names. That account must be in `accounts`, whatever devices are listed for it. `connectAs` alone does not admit an account: list it in `accounts` to open sessions as it. A refusal names the accounts that are allowed. Only the Node's own `ssh` part is read, so a mistake in `recipes`, in `devices` or in another Node does not stop a session.

Host keys follow the same rule as [the access commands](#reach-the-machine): `known_hosts` must already trust the key, and nothing offers to accept the Node's key. Every session is a new connection. Agent, X11 and port forwarding are off. No setting in the SSH configuration can replace, skip or detach the shell or command, add a local one, or cut off its input. SSH may ask for a password or passphrase on the terminal. Handspike never reads it.

Everything after `--` is the command. As with `ssh`, its words are joined with spaces and the account's shell on the Node reads the result, so quote a command that needs its spacing or special characters kept. An empty command, such as `-- ''`, is refused, because SSH would open a login shell instead. Input, output and errors pass through as they do with `ssh`, whose escape characters work in an interactive session. The exception is `~^Z`, which stops only `ssh` and leaves the terminal without a prompt. Press Ctrl-Z, then run `fg` to go on. An interactive session has a terminal when this command has one. A command never has one, so a program that needs a terminal, such as `sudo` asking for a password, belongs in a session. Nothing is run a second time.

| Exit status | Meaning |
| --- | --- |
| The remote status | The command, or the shell of a session, ended with it. |
| 255, with a message that SSH did not log in | Nothing ran. The message says what to check. |
| 255, otherwise | The login worked. If SSH itself failed, a message gives its reason when it logged one. Without one, the remote status was 255 or a signal ended it, and SSH does not tell those two apart. What ran may have finished or not. |
| 129, 130, 131 or 143, after a signal here | `handspike` was interrupted, for example by Ctrl-C during a command. A command that had started may still be running on the Node. |
| 1 or 2, with a message that the request was refused | Nothing was sent, for example for an unknown Node or account. |

Each session that logged in adds one line of JSON to `sessions.jsonl` in the Hub directory, a private file, when it ends:

```ts
type Session = {
  node: string
  account: string
  kind: 'session' | 'command'
  startedAt: string
  endedAt: string
  exitStatus: number
}
```

Times are UTC, and `startedAt` is when SSH was started. `exitStatus` is the status that `handspike` exits with. The line never holds the command, its output or a key, and does not say who opened the session. If it cannot be written, a warning says so. The warning changes neither the exit status nor what it means. A session whose `handspike` process is killed, or ended at once by Ctrl-\ or a second Ctrl-C, leaves no line, and one opened with plain `ssh` never does. Nothing trims the file.

## Limits

- Only `~/.ssh/authorized_keys` is read and changed. SSH can also accept keys from other files or a directory service. Removing a key here does not prove that the device is locked out, and it does not end a session already open.
- A machine is recognized by its host key, and an account by its user ID and home directory. A replacement that has all of these, such as one restored from an image of the old machine, passes for the old one. Review its next plan as a first one, or use `access forget` before it.
