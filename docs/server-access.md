# Additional accounts and SSH device keys

Use `handspike-hub node access` on the Hub for an explicitly selected
server recipe. Use disposable VMs only during the pilot. Pairing works
without SSH and never creates accounts, installs keys or grants sudo.
The operator prepares the managed account and initial access. Where the
Hub has no suitable SSH login, leave setup and recovery to the operator.

This command manages one additional account across the servers in a
recipe. Use another recipe for another account. The Hub performs the
work over SSH even when the Agent service is stopped. A normal plan,
apply, check-in or automatic update never runs this recipe.

## Prepare and check the route

1. Pair the Node normally. Confirm its managed account and the location
   of the Agent state folder. Check the SSH address, port and host public
   keys through a trusted channel such as the VM console. Preserve an
   independent console or recovery path.
2. Provide a separate non-root administrator login. Generate its SSH
   identity on the Hub and keep the private file readable only by the
   serving account. The administrator must admit that key without a
   prompt. The Hub uses OpenSSH with no user configuration, password,
   forwarded agent or shared login. It must be able to use the key file
   non-interactively. Supply its path on the command line only.
3. Verify the administrator can run the checked executor as root, as
   the managed account and as the additional account, once present.
   This needs non-interactive sudo for the SSH executor's shell and
   commands. Verify the actual local policy before granting that power.
   Leave the Agent's permissions unchanged. The command checks a fresh
   SSH login, the login name, uncached sudo to root, and the effective
   accounts. A cached password or a rule for `true` alone will fail.
4. Provide the Hub's builds folder with the matching Agent binary for
   each platform at the Hub version. The Hub checks and, if needed,
   installs its root-owned executor helper even during planning.
   It uses that helper as the managed account to check the current
   pairing locally. Only a fresh challenge digest comes back. A revoked,
   replaced, incomplete or mismatched pairing cannot authorize a change.
5. Generate a different key pair on each connecting device. Keep each
   private key there. Copy only the single public line from its `.pub`
   file to the recipe. Compare the fingerprints with
   `ssh-keygen -l -E sha256 -f device.pub` on the device.

The additional account must be distinct from root, the administrator,
the account running the Agent and the Hub's adoption account
`handspike`. Its home must be a real directory it owns under trusted
parents. Check that the SSH service uses `~/.ssh/authorized_keys` and
permits the account under the local policy. Resolve alternate key
sources, certificates, login restrictions and ACLs with the operator.
Handspike leaves passwords, existing account attributes, sudo rules,
SSH service settings and other key sources alone.

| Platform | When `create` is true and the account is missing |
| --- | --- |
| Debian | `useradd` makes a local account and group with `/home/<account>` and `/bin/sh`. There is no password setup. Verify that the local SSH policy permits public-key login. |
| macOS | `dscl` makes a hidden account with a free UID from 401, primary group 20, password field `*`, `/Users/<account>` and `/bin/sh`. When the Remote Login group `com.apple.access_ssh` exists, creation adds this account to it. Enable Remote Login separately. |

New homes use mode 0700. Existing accounts keep their permissions. An
existing account excluded by Remote Login needs operator preparation.
The Hub checks ownership and permissions before touching the keys. A
new `.ssh` has mode 0700 and a new file has mode 0600. A replacement
keeps the existing safe file mode and backs up the reviewed bytes under
`~/.local/state/handspike/backups/access-<run>/home/.ssh/authorized_keys`
in the additional account. If local provisioning supplies keys during
creation, inspect them and plan again.

## Select the servers and review the plan

Keep the JSON recipe in the Fleet configuration. Replace the example
public key placeholders and pass the chosen file to the Hub. Each
server names its own route. A server named with just `node` stays in
the result with a hold for operator setup.

```json
{
  "pattern": "server",
  "account": "extra",
  "servers": [
    {
      "node": "node-a",
      "ssh": {
        "address": "node-a.example.com",
        "port": 22,
        "host_keys": ["ssh-ed25519 HOST_PUBLIC_KEY"],
        "administrator": "operator",
        "managed_account": "user"
      }
    },
    {
      "node": "node-b",
      "ssh": {
        "address": "node-b.example.com",
        "host_keys": ["ssh-ed25519 OTHER_HOST_PUBLIC_KEY"],
        "administrator": "operator",
        "managed_account": "user"
      }
    }
  ],
  "keys": [
    {"device": "desk", "key": "ssh-ed25519 DESK_PUBLIC_KEY"},
    {"device": "mobile", "key": "ssh-ed25519 MOBILE_PUBLIC_KEY"}
  ]
}
```

The port defaults to 22. If needed, set `ssh.agent_state` to the actual
absolute or home-relative state folder. The default is
`~/.local/state/handspike-agent/state` under the managed account.
Account and device names use simple lower-case identifiers. Use a bare
Ed25519, RSA, ECDSA or OpenSSH security-key public key, optionally with
a comment. The Hub writes the device name as the comment.

Run as the Hub account with its usual database and builds folder. Add
`--database` and `--builds` when using other paths.

```sh
handspike-hub node access --recipe "$recipe" --identity-file "$identity"
```

Review every server's address, host key fingerprints, administrator,
identity fingerprint, managed account, platform, account creation,
`addToRemoteLogin` membership, key additions, removals and warning. A missing account holds the change. Prepare it or
add `"create": true` to the recipe and review a new plan. Planning never
changes access or saves a new route. With `grantRoute` true, approval
also pins the SSH route for later verification. These pins must agree
with adoption. They grant no automatic reinstall and store no private
identity. A failed apply may already have recorded the approved route.

**Check the route before approving it.** Approval fixes the address, port,
host keys, administrator, managed account and Agent state folder for this
Node. Handspike cannot replace these pins yet. Re-adoption cannot change
the pinned managed account either. If the route stops working, restore it
through an independent login or console. If you cannot restore it, manage
access separately, including any outstanding key revocations.

Pass one reviewed digest for each approved Node in the same invocation.

```sh
handspike-hub node access --recipe "$recipe" --identity-file "$identity" \
  --approve "$digest_a" --approve "$digest_b"
```

The Hub inspects each Node again under the same locks used for adoption.
Changes to the requested keys, identity file, pairing or target account
state require a fresh plan and approval. A fresh plan cannot change the
approved route. An unavailable or unapproved server
is unconfirmed. Other approved servers can still finish. A nonzero
apply exit means at least one outcome needs attention. Check every row.

## Withdraw a device or enforce an exact list

The default mode is `additive`. Omitting even a key Handspike installed
keeps it authorized. Retained lines keep their comments and options.
To withdraw one device, explicitly include its public key and set
`revoke` on that entry across the selected servers.

```json
{"device": "desk", "key": "ssh-ed25519 DESK_PUBLIC_KEY", "revoke": true}
```

The key's fingerprint identifies every matching line, including copies
with a different comment or restrictions. Inspect the full removal
list. To remove all keys outside the declared set for this account,
set `"mode": "exact"`. An empty `keys` list in exact mode requests
removal of all keys. A malformed key file, certificate policy or a second
`authorized_keys2` file needs operator review. If an interrupted removal
left `authorized_keys` aside, the command holds and names where the file
is, because its keys could return. Move the file back or delete it, then
plan again. The Hub reads up to 1 MiB of UTF-8 key file data.

**A last-key warning means that the account could lose SSH access.**
It also appears when only new or restricted keys would remain. Review
the affected Node and recovery route. Approve only with a matching
digest and `--approve-last-key`. The Hub opens a second independent SSH
login and checks the pairing, sudo, target account, write access and
plan again. An inconclusive check leaves the key in place. After each
change the Hub checks a fresh login and sudo and rereads the result.

`confirmed` and `revoked` describe the verified key file on that Node.
They cannot end existing sessions or exclude access granted by other
means. Check fresh, independent logins from the withdrawn and retained
devices, each offering only its own key. Confirm the administrator can
still recover. For an unconfirmed server, check the last known outcome,
the route and sudo from the independent recovery path. Inspect actual
state and plan again. Never assume a lost acknowledgment means the
change failed. SSH device revocation and `node revoke`, which ends
pairing credentials, are separate operations.
