# Manage which devices can log in

Name the accounts on a Node that accept SSH logins and the devices approved for each. Preview the difference, then apply it. Handspike adds and removes public keys on accounts that already exist. It never creates an account, changes sudo rules, changes Remote Login or handles a device's private key.

```sh
handspike access plan --state ./hub --fleet ./fleet --node node-b
handspike access apply --state ./hub --fleet ./fleet --plan <id>
```

Run both on the Hub machine. They open an SSH connection from the CLI, so they work while the Hub service or the Node's Agent is stopped, and on a machine that was never paired. `--state` names an existing private Hub directory. These commands are not offered over MCP.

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
- `connectAs` is the starting login, which the operator can already use. It needs no entry in `accounts`. Without one its keys are never changed.
- `default` is the account an interactive login uses when none is named. It must appear in `accounts`. These commands show it and do not act on it.
- `accounts` maps each login account to its approved devices. An empty list approves none.

`account` keeps its meaning, the account that runs recipes. It has no effect on logins. `devices` and `ssh` are optional and have no effect on recipes, inventory or their revisions. Reject an unknown device, an unknown field and `root`. An account whose user ID is 0 is blocked under any name.

## Reach the machine

Use the operator's own `ssh` program, configuration, agent and `known_hosts`. SSH may ask the operator for a password or passphrase on the terminal when it opens the first connection. Require a host key that `known_hosts` already trusts, whatever the SSH configuration says. An unknown or changed key ends the command before any login, password or change is sent. The message says how to check the key and never offers to accept it.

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
| `manage` | The device is approved and its key is already in the file. Management starts and the file stays as it is. |
| `remove` | The key is managed, in the file and no longer approved. |
| `forget` | The key is managed, gone from the file and no longer approved. |
| `null` | The key is approved, managed and in the file. |

A key is identified by its type and data, so a device given a new key gets an `add` and a `remove`. Dropping an account from `accounts` withdraws approval from all its devices. Dropping the `ssh` block or the Node does not: the plan fails and asks for the definition back, and the managed keys stay on record. To retire a Node's access, leave the block and empty the lists.

Keys that are neither approved nor managed are listed as unmanaged with their type, fingerprint and comment. Handspike never changes them. A line it cannot read, or one that names a certificate authority, is also unmanaged and kept byte for byte.

An account is blocked, with a reason, when it does not exist, sudo refuses, its file cannot be read, or `.ssh` or the key file is a symbolic link or not a regular directory and file. Nothing changes on a blocked account and its managed keys stay on record. Other accounts can still go ahead.

A plan warns when:

- a removal leaves an account with no keys;
- a removal takes the key that the starting login is using;
- the home directory, `.ssh` or the key file can be written by others, which makes SSH ignore the keys;
- Remote Login on macOS does not admit the account, which refuses the login even with a correct key.

Approving a plan accepts its warnings.

## Apply a plan

A plan with something to do carries a single-use ID. It authorizes those steps on that Node. A newer plan for the Node replaces it. Before the first change, apply reads the declaration and every account again. If the declaration, managed keys, key files, blocked accounts or warnings differ from the plan, the attempt is `stale` and changes nothing.

One apply runs at a time per Hub directory. The attempt is saved as `uncertain` before the first change, so an interrupted run never leaves a usable ID or a missing record.

1. Keep the first connection open until the end.
2. Test the logins that must survive. These are the logins to each account about to change, using any key that is in its file, is not being removed and can be used by SSH on this machine without a prompt.
3. Make every addition, one account at a time, then every removal, with the starting login's own account last.
4. After each write, read the file back and repeat the tests for that account. Also test each added key that this machine can use.

Each write replaces the file as a whole with mode 0600, and only if it still holds the content just read. A missing `.ssh` is created with mode 0700. Another program that writes the file at the same instant can still lose its change.

If a login that worked before no longer works, retry it briefly. If it still fails, put the previous file back over the open connection, confirm its content and stop. The steps of that write are `undone`. If the file cannot be put back or holds something other than what was written, they are `uncertain`.

If an added key is refused, keep it, report the refusal and stop before the next write. No removal runs after a refused login, so a replacement key that does not work never costs the old one.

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
  steps: (Step & {
    outcome: 'verified' | 'undone' | 'failed' | 'uncertain' | 'unattempted'
    login: 'works' | 'refused' | 'not-tested' | null
  })[]
}
```

A step is `verified` when the file, read back, holds the intended keys. `login` is separate evidence. It is `works` only after a fresh login, over a new connection, that used this device's key. It is `not-tested` when this machine cannot use the key, which is the normal answer for another device. The key is installed and nothing more is claimed. It is null for a removal, a `forget` and a step that did not run.

An attempt is `verified` when every action is verified and no login was refused, `partial` when some actions were verified and others were not or a login was refused, and `failed` when none was verified and the state is known. Any uncertain step makes the attempt `uncertain`. A plan shows the last attempt for its Node.

The Hub directory holds the managed keys, the latest plan and the last attempt per Node in a private file. Only a verified step changes what is managed. The file holds public keys and device names, never a password or the comment of an unmanaged key.

## Limits

- Only `~/.ssh/authorized_keys` is read and changed. SSH can also accept keys from other files or a directory service. Removing a key here does not prove that the device is locked out, and it does not end a session already open.
- The record follows the Node's name. `known_hosts` decides which machine that is. After a machine is replaced, review the next plan as a first one.
