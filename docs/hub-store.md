# Keep and recover the Hub's store

The Hub keeps each secret it holds as an encrypted entry in its database. Today those are the Hub credential of every Node, the Hub's trust anchor, which `serve` makes at its first start, and the input values of the latest run of each [procedure](procedures.md) attempt. It keeps those to continue a run after a restart and to fill the downs of a [rollback](procedures.md#roll-back), and deletes them when the attempt is rolled back or a run starts a new attempt.

Three files sit together in the Hub's state folder:

| File | What it holds |
|---|---|
| `hub.db` | The database, with every store entry as ciphertext |
| `hub.db.store-key` | The store key, which opens the entries |
| `hub.db.trust` | The trust count, which shows a database older than what its Hub recorded |

The `ssh` folder beside them holds the key pair and the pinned host keys that the Hub logs in to adopted machines with. The database does not contain them.

Every command on this page runs on the Hub's machine, as the Hub's account, and takes `--database` when the database is not in the default place.

## Export a recovery key

A copy of the database is useless without the store key. Export the key once the Hub has started for the first time, and again after every rotation.

```sh
handspike-hub store export-key recovery.key
```

The command writes `recovery.key` with mode 0600 and refuses a file that exists. It never prints the key. Export to a folder on the Hub's own disk: a removable volume formatted as FAT or exFAT cannot take the file directly, so copy it there afterward and delete the first copy. Move the file off the Hub and keep it where the fleet's owner can reach it when the Hub is gone. Whoever holds the file and a copy of the database can call every Agent, and can pose as the Hub.

## Back up the database

Make every copy with SQLite's `VACUUM INTO`, whether the Hub is running or stopped. Name a file that does not exist:

```sh
(umask 077 && sqlite3 ~/.local/state/handspike-hub/hub.db "VACUUM INTO 'hub-backup.db'")
```

Do not copy `hub.db` as a file. After a crash, what the Hub wrote last can still be in `hub.db-wal`, so a plain copy of `hub.db` can lack it, and can even be empty. `VACUUM INTO` reads both files and writes one whole database. The copy holds every store entry only as ciphertext, and `umask 077` keeps it readable only by the Hub's account.

The rest of the database is not encrypted. It holds plans, run records and digests that cover the inputs of procedures and steps. Handspike replaces a value it recognizes as sensitive with a marker, `<redacted 1a2b3c4d>`, which is the start of the value's SHA-256 hash. Whoever has the copy can try guesses against a marker or a digest, so a short or guessable value can be recovered, even after the Hub deleted the value itself. Put no password, token or key in a recipe or an input.

Leave `hub.db.store-key` and `hub.db.trust` out of the backup. The recovery key is the copy of the first. The second must not travel with the database, because the Hub compares them to find a restore.

A copy of the database opens only with the store key of the time it was made. Note which recovery key goes with each copy.

If you adopt machines with `node adopt`, also copy `id_ed25519`, `id_ed25519.pub` and `known_hosts` from the `ssh` folder beside the database:

```sh
(umask 077 && mkdir -p hub-backup-ssh && cp ~/.local/state/handspike-hub/ssh/id_ed25519 ~/.local/state/handspike-hub/ssh/id_ed25519.pub ~/.local/state/handspike-hub/ssh/known_hosts hub-backup-ssh/)
```

Copy them again after each adoption, because each one adds host keys. The private key is not encrypted, and it logs in to every adopted machine. Protect it like the recovery key.

## Restore a database on the same Hub

1. Stop the Hub.
2. Replace `hub.db` with the copy. Remove `hub.db-wal` and `hub.db-shm` when they are there. Leave the `ssh` folder as it is.
3. Start the Hub. It refuses to start and names the restore hold when the copy is older than something the Hub recorded since: a pairing, a revocation, the SSH route of an adoption or of `node access`, or work for a Node. When it names the store key file instead, the copy is from before a rotation: move `hub.db.store-key` away, and put the recovery key of that time in place with `store restore-key`.
4. Confirm the restore:

   ```sh
   handspike-hub store confirm-restore
   ```

   The command lists every Node the restored database holds as paired or revoked. It also ends the work that was going on in the copy, because the Hub does not know what ran after the copy was made:

   - A [procedure](procedures.md) that was running is recorded as stopped, and so is a rollback that was running. The command names each one. Check its Nodes before you start it again.
   - A Node that was behind no longer is. The command names each one. The Hub finishes no apply from before the restore on its own, so a Node receives nothing until you apply.

   What the stages of a procedure had released in the copy stays released. A listed declaration that a stage released after the copy was made waits for that stage again.
5. Revoke each Node that was revoked or paired again after the copy was made, if the command listed it. Until you do, the Hub accepts the credentials that the revocation or the new pairing had ended:

   ```sh
   handspike-hub node revoke node-a
   ```

6. If a scheduled package upgrade was on hold because its [outcome is unknown](packages.md#when-an-upgrade-has-an-unknown-outcome), check on the Node that nothing of it still runs. The restored Hub can make the Agent drop that hold, and the Agent then starts the upgrade again.

   Start the Hub. It brings each Node's Agent and CLI to its own version, as at every start.
7. Pair again each Node that was paired after the copy was made, as [Pair a Node with the Hub](pairing.md#replace-a-pairing) describes. A Node that you revoked in step 5 needs no `--replace`.
8. Once each Node has reported, look for network holds in `handspike-hub node list`. A Node shows one when a network change on it failed before or after the copy was made. [Recover the hold](network-recovery.md#recover-a-hold-the-hub-did-not-record) before you apply anything else to that Node.
9. Plan every Node again, those the command did not name included, and apply what each still needs:

   ```sh
   handspike-hub node plan node-a --fleet "$checkout"
   ```

   If the Agent refuses an apply with `network_held`, go back to step 8 for that Node.

   The restored database cannot tell any of these things, when they happened after the copy was made:

   - A Node fell behind, or a stage released a declaration.
   - A procedure started. Check its Nodes before you start it again, because its actions may have run.
   - A Node that was already paired was adopted. Run `node adopt` again for that Node. Until then, a network change does not prove the managed SSH login.
   - An SSH route was approved. Run [`node access`](server-access.md) again for that Node. Until then, a network change does not prove the administrator's SSH login.

### Which copies are held

The Hub raises the trust count in `hub.db` and `hub.db.trust` before it records any of these, and again together with the record:

- A pairing or a revocation.
- The SSH route of a Node, when `node adopt` first records it or an operator approves it with `node access`.
- A push of a run to a Node.
- An apply that leaves a Node behind, or a Node that has caught up.
- The start or the end of a procedure or a rollback, and the start or the end of each of its stages. The release of a listed declaration is the start of a stage.

A copy made before one of them, or while the Hub was recording it, has a lower count than `hub.db.trust`, so the Hub is held. A copy with nothing newer behind it opens without a hold, and the Hub goes on from it.

The progress of a step alone does not hold a copy, because the Agent reports it again. A step that was cut off during a run from before the Hub last started has an unknown outcome, even when it never started, because the Hub cannot tell the two apart. Check the Node, then apply again.

A Hub that crashes is not held when it starts again, even when it crashed while it raised the count. When the disk is full, the pairing, the push or the procedure fails with an error, and the Hub sends nothing until it has written both counts. The change itself can already be recorded when only the last write failed. Free some space, then check with `node list` or `procedure status` before you repeat the command.

## Rebuild a Hub on a new machine

1. Install the Hub, and put the copy of the database in its state folder as `hub.db`. Put the Agent and CLI builds of the Hub's version in its builds folder, by default `builds/<version>` beside `hub.db`. Without them the Hub can neither update a Node nor check a managed SSH login, so `verify-network` cannot clear a hold on a Node with an SSH route.
2. If the Hub adopted machines, put your copies of `id_ed25519`, `id_ed25519.pub` and `known_hosts` in the `ssh` folder beside `hub.db`, as the Hub's account:

   ```sh
   mkdir -p ~/.local/state/handspike-hub/ssh
   cp hub-backup-ssh/id_ed25519 hub-backup-ssh/id_ed25519.pub hub-backup-ssh/known_hosts ~/.local/state/handspike-hub/ssh/
   chmod 700 ~/.local/state/handspike-hub/ssh
   chmod 600 ~/.local/state/handspike-hub/ssh/id_ed25519
   ```

   Do this before the Hub starts and before any `node adopt`. Replace the files that are already there: `node adopt` makes a new key when it finds none, even when it then refuses the adoption.
3. Put the recovery key in place:

   ```sh
   handspike-hub store restore-key recovery.key
   ```

   The command refuses a recovery key that is not the key of this database, such as one exported before a rotation.
4. Confirm the restore, then revoke as in the section above. A rebuilt Hub has no trust file, so it is always held.
5. Start the Hub, then pair again, recover each network hold and plan every Node again as in the section above. Without the files of step 2, `verify-network` cannot clear a hold on an adopted Node.

A Hub at a new address must also pair every Node again, because each Node sends its credentials only to the origin it was paired with. Give `serve` the new name with `--name`.

## Recover without a recovery key

When the store key file and every recovery key are lost, no entry can be opened. Reset the store:

```sh
handspike-hub store reset --yes
```

The command deletes every entry and makes a new key. It refuses while a store key file is in place. A procedure that was running stops before its next stage, because its input values are gone. For the same reason, a rollback that was running stops, and a procedure that takes inputs can no longer be rolled back by command until it has run again. The trust anchor goes with the entries, and the Hub makes a new one when it next serves. Every Agent and CLI then refuses the Hub, because the anchor it holds did not sign the Hub's new certificates. The reset alone does not end their credentials: the Hub accepts them until you pair the Node again or revoke it. When they may have leaked, revoke the Node at once. `node list` shows each Node as `to pair again`. Pair each Node again, with no `--replace`, as [Pair a Node with the Hub](pairing.md#pair-again-after-a-store-reset) describes. Export a recovery key when the reset is done.

On a rebuilt machine, confirm the restore after the reset.

## Rotate the store key

Rotate the key when a recovery key, or a copy of the key file, may have reached someone it should not.

```sh
handspike-hub store rotate-key
handspike-hub store export-key recovery-2.key
```

A running Hub needs no restart. A recovery key exported before the rotation no longer opens the Hub's database. It still opens every copy of the database made before the rotation, and the new key does not. So take a new copy of the database after the rotation, then destroy each earlier copy together with its recovery key. Destroying only the old key leaves copies nothing can open. Keeping an old copy keeps the key that may have leaked.

Rotation changes the store key only. A Hub credential that may have leaked is replaced by [pairing its Node again with `--replace`](pairing.md#replace-a-pairing).

Neither replaces the private key of the trust anchor, which is also in the store. Whoever had a store key and a copy of the database that it opens can go on posing as the Hub, and an Agent that reaches them sends its credential. When that may have happened, first stop the Agent on every Node. Revoking protects only the Hub: until a Node is paired again, its Agent trusts the old trust anchor and the old Hub credential, so whoever poses as the Hub can run work there. Then make a new trust anchor: stop the Hub, move `hub.db.store-key` away, and follow [Recover without a recovery key](#recover-without-a-recovery-key). Revoke every Node at once, then pair each one again. Start each Agent only after its Node is paired again.

## Upgrade the Hub

Stop the running Hub before you use a newer `handspike-hub`, then start the new one. When a newer version changes the database, it first writes a copy beside it, `hub.db.pre-<n>`, that the earlier version can still read.

While an earlier Hub serves the database, a newer `serve` refuses, and so does any newer command that would have to change the database. Neither changes it. While no Hub serves, the first newer command changes the database, and an earlier Hub then refuses to open it.

## Upgrade a Hub whose Nodes were paired by a bundle

A Hub from before the store kept each Hub credential in its database in plain form. A Hub from before pairing requests paired each Node with a pairing bundle, whose credentials travelled without the Hub's encryption. The first start of the current version ends every such pairing: it deletes the hashes of every Agent and CLI credential and every Hub credential, and keeps each Node's recorded state and history.

1. Stop every program that reads the database, then start the Hub. It removes the old credentials from the database file and its log, and warns of each Node it holds no Hub credential for. When it cannot finish because another program has the database open, it refuses and says so: stop that program and start the Hub again.
2. Pair each of those Nodes again, with no `--replace`, as [Pair a Node with the Hub](pairing.md) describes, or with `node adopt`. Until then the Hub refuses the Node's Agent and CLI, and pushes it no run. `node list` shows each such Node as `to pair again`.
3. Export a recovery key.
4. Delete the backups the upgrade made, every `hub.db.pre-<n>`, once every Node is paired again. Those files hold the old credentials, some in plain form. Also delete any folder named `hub.db.backup-*`, which an upgrade that was killed leaves behind, while no `handspike-hub` command runs. It can hold the same credentials.

## What each refusal means

| Message | Cause | What to do |
|---|---|---|
| The Hub's store key file is missing | The database records a key, and no key file is beside it | Restore the recovery key, or reset the store |
| Another handspike-hub process holds the lock | A Hub already uses this folder, or a command is changing a database in it | Run the command again in a moment. If it refuses again, stop the running Hub, then run it again |
| The store key file holds another store's key | The key file is not the one this database's entries were encrypted under | Move that file away, then restore the recovery key or reset the store |
| The Hub is in the restore hold | The database and the trust file disagree | Run `store confirm-restore`, revoke, start the Hub, then pair and plan as above |

A database copied before the store existed carries no trust count. Restored where no store key file and no trust file is, it starts unheld. Revoke again every Node that was revoked after that copy was made.

A copy made by a Hub that did not yet raise the trust count for its work can open without a hold although work followed it. Make a new backup after you update the Hub, and do not restore an older one.
