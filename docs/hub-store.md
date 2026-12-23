# Keep and recover the Hub's store

The Hub keeps each secret it holds as an encrypted entry in its database. Today those are the Hub credential of every Node, the Hub's trust anchor, which `serve` makes at its first start, and the input values of the latest run of each [procedure](procedures.md) attempt. It keeps those to continue a run after a restart and to fill the downs of a [rollback](procedures.md#roll-back), and deletes them when the attempt is rolled back or a run starts a new attempt.

Three files sit together in the Hub's state folder:

| File | What it holds |
|---|---|
| `hub.db` | The database, with every store entry as ciphertext |
| `hub.db.store-key` | The store key, which opens the entries |
| `hub.db.trust` | The trust count, which shows a restored database |

Every command on this page runs on the Hub's machine, as the Hub's account, and takes `--database` when the database is not in the default place.

## Export a recovery key

A copy of the database is useless without the store key. Export the key once the Hub has started for the first time, and again after every rotation.

```sh
handspike-hub store export-key recovery.key
```

The command writes `recovery.key` with mode 0600 and refuses a file that exists. It never prints the key. Export to a folder on the Hub's own disk: a removable volume formatted as FAT or exFAT cannot take the file directly, so copy it there afterward and delete the first copy. Move the file off the Hub and keep it where the fleet's owner can reach it when the Hub is gone. Whoever holds the file and a copy of the database can call every Agent.

## Back up the database

Copy `hub.db` while the Hub is stopped, or take a copy from a running Hub with SQLite's `VACUUM INTO`. The copy holds every secret only as ciphertext.

Leave `hub.db.store-key` and `hub.db.trust` out of the backup. The recovery key is the copy of the first. The second must not travel with the database, because the Hub compares them to find a restore.

A copy of the database opens only with the store key of the time it was made. Note which recovery key goes with each copy.

## Restore a database on the same Hub

1. Stop the Hub.
2. Replace `hub.db` with the copy. Remove `hub.db-wal` and `hub.db-shm` when they are there.
3. Start the Hub. It refuses to start and names the restore hold, because the copy is from before a pairing or a revocation. When it names the store key file instead, the copy is from before a rotation: move `hub.db.store-key` away, and put the recovery key of that time in place with `store restore-key`.
4. Confirm the restore:

   ```sh
   handspike-hub store confirm-restore
   ```

   The command lists every Node the restored database holds as paired or revoked. A [procedure](procedures.md) that was running when the copy was made is recorded as stopped, and so is a rollback that was running, because the Hub does not know what ran after it. Check its Nodes before you start it again.
5. Revoke each Node that was revoked after the copy was made:

   ```sh
   handspike-hub node revoke node-a
   ```

6. Pair again each Node that was paired after the copy was made, as [Pair a Node with the Hub](pairing.md#replace-a-pairing) describes. The restored database holds that Node's earlier credentials, or none.
7. Start the Hub.

The Hub is not held when the copy holds the same trust count as the trust file. That copy was made after the last pairing or revocation, so it trusts the same Nodes.

## Rebuild a Hub on a new machine

1. Install the Hub, and put the copy of the database in its state folder as `hub.db`.
2. Put the recovery key in place:

   ```sh
   handspike-hub store restore-key recovery.key
   ```

   The command refuses a recovery key that is not the key of this database, such as one exported before a rotation.
3. Confirm the restore, then revoke and pair as in the section above. A rebuilt Hub has no trust file, so it is always held.
4. Start the Hub.

A Hub at a new address must also pair every Node again, because each Node sends its credentials only to the origin it was paired with. Give `serve` the new name with `--name`.

## Recover without a recovery key

When the store key file and every recovery key are lost, no entry can be opened. Reset the store:

```sh
handspike-hub store reset --yes
```

The command deletes every entry and makes a new key. It refuses while a store key file is in place. A procedure that was running stops before its next stage, because its input values are gone. For the same reason, a rollback that was running stops, and a procedure that takes inputs can no longer be rolled back by command until it has run again. The trust anchor goes with the entries, and the Hub makes a new one when it next serves. Every Agent and CLI then refuses the Hub, because the anchor it holds did not sign the Hub's new certificates. `node list` shows each Node as `to pair again`. Pair each Node again, with no `--replace`, as [Pair a Node with the Hub](pairing.md#pair-again-after-a-store-reset) describes. Export a recovery key when the reset is done.

On a rebuilt machine, confirm the restore after the reset.

## Rotate the store key

Rotate the key when a recovery key, or a copy of the key file, may have reached someone it should not.

```sh
handspike-hub store rotate-key
handspike-hub store export-key recovery-2.key
```

A running Hub needs no restart. A recovery key exported before the rotation no longer opens the Hub's database. It still opens every copy of the database made before the rotation, and the new key does not. So take a new copy of the database after the rotation, then destroy each earlier copy together with its recovery key. Destroying only the old key leaves copies nothing can open. Keeping an old copy keeps the key that may have leaked.

Rotation changes the store key only. A Hub credential that may have leaked is replaced by [pairing its Node again with `--replace`](pairing.md#replace-a-pairing).

## Upgrade a Hub whose Nodes were paired by a bundle

A Hub from before the store kept each Hub credential in its database in plain form. A Hub from before pairing requests paired each Node with a pairing bundle, whose credentials travelled without the Hub's encryption. The first start of the current version ends every such pairing: it deletes the hashes of every Agent and CLI credential and every Hub credential, and keeps each Node's recorded state and history.

1. Stop every program that reads the database, then start the Hub. It removes the old credentials from the database file and its log, and warns of each Node it holds no Hub credential for. When it cannot finish because another program has the database open, it refuses and says so: stop that program and start the Hub again.
2. Pair each of those Nodes again, with no `--replace`, as [Pair a Node with the Hub](pairing.md) describes, or with `node adopt`. Until then the Hub refuses the Node's Agent and CLI, and pushes it no run. `node list` shows each such Node as `to pair again`.
3. Export a recovery key.
4. Delete the backups the upgrade made, every `hub.db.pre-<n>`, once every Node is paired again. Those files hold the old credentials, some in plain form.

## What each refusal means

| Message | Cause | What to do |
|---|---|---|
| The Hub's store key file is missing | The database records a key, and no key file is beside it | Restore the recovery key, or reset the store |
| The store key file holds another store's key | The key file is not the one this database's entries were encrypted under | Move that file away, then restore the recovery key or reset the store |
| The Hub is in the restore hold | The database and the trust file disagree | Run `store confirm-restore`, then revoke and pair as above |

A database copied before the store existed carries no trust count. Restored where no store key file and no trust file is, it starts unheld. Revoke again every Node that was revoked after that copy was made.
