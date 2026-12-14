---
type: adr
title: "ADR-0052 - The Hub's store encrypts its entries under a key file, and a restored database is held"
description: "The Hub keeps each secret as an encrypted entry in its database, under one key in a file beside it. The owner exports that key as the recovery key. A trust count, kept in the database and in a second file, stops a Hub whose database was restored from before a pairing or a revocation."
status: accepted
created: 2026-12-14
modified: 2026-12-14
---

# ADR-0052 - The Hub's store encrypts its entries under a key file, and a restored database is held

## Context

[ADR-0009](0009-the-hub-holds-secrets-and-extensions-declare-them.md) gives the Hub an encrypted store and leaves open how it encrypts, what unlocks it and how it is recovered. [ADR-0042](0042-bearer-credentials-and-the-hub-pairs-and-revokes-a-node.md) kept the Hub credential of every Node in the database in plain form until that store existed. A copy of the database, or of a backup the migration runner makes, was then enough to call every Agent.

Two more facts shape the store. The Hub restarts with nobody present, so whatever unlocks the store must be readable then. And restoring the database from a backup brings back the credentials of a Node revoked since, with nothing to show it.

## Decision

### Entries

The store is a table in the Hub's database. An entry has a name and a value. The Hub keeps the value only as ciphertext: AES-256-GCM under the store key, with a new random 96-bit nonce for each write. The entry's name is authenticated with the value, so an entry copied to another name does not open. Each entry records the identity of the key that encrypted it.

The store holds two kinds of entry:

| Entry | Value |
|---|---|
| `hub-credential/<node>` | The Hub credential the Hub presents to that Node's Agent |
| `tls-anchor` | The private key and the certificate of the Hub's trust anchor ([ADR-0051](0051-the-agent-opens-an-encrypted-connection.md)) |

A Hub makes its trust anchor the first time it serves TLS, which only the rig's proof does. The shipped `serve` neither makes the anchor nor reads it.

The secrets a declaration names ([ADR-0009](0009-the-hub-holds-secrets-and-extensions-declare-them.md)) become entries of this store when they are built. Nothing outside the Hub reads an entry.

Pairing and revocation write the store in the transaction that changes the Node's other credentials, so the three credentials of a Node still change together.

An entry that does not open is an error, never an absent entry. The message names the entry and what to do, and never a value, a key or a ciphertext.

### The store key

The store key is 32 random bytes in one file beside the database, named for it: `<database>.store-key`. The file is JSON that grows only by adding fields. It holds a format number, the key and the key's identity. Its mode is 0600. The Hub sets that mode before it reads the file and refuses a file whose mode it cannot set.

The database records the identity of its key. A Hub that opens a database that records none, with no key file and no trust file beside it, makes a key and a trust file and records them. That is a new Hub, or one that kept its Hub credentials in plain form.

The key file is not in the database, so no copy of the database holds it. The store protects a copied database and every backup of it. It does not protect against someone who reads the files of the Hub's account, who has the key file too.

Every command that opens a database that records a key checks the key file first, and stops with a message that gives the ways out. Only `store restore-key` and `store reset`, the ways out, run:

| Found | Ways out |
|---|---|
| No key file | Restore the recovery key, or reset the store |
| A key file whose identity is not the one the database records | Move that file away, then restore the recovery key or reset the store |

A database that records no key is not checked against a key file. Beside a key file it is in the restore hold below.

`handspike-hub store reset --yes` deletes every entry and makes a new key. It refuses while a key file is in place. It leaves the hashes of the Agent and CLI credentials, so each paired Node is then in the state the migration below leaves one in, and must be paired again. A Hub that serves TLS makes a new trust anchor when it next starts, which every caller must be given in a new verified setup.

Every change to the key file is made while holding the database's write lock, and a Hub removes a file it finds left over only while holding that lock. So one Hub process never acts on a file that another is part way through writing.

### The recovery key

The recovery key is a copy of the store key file that the fleet's owner keeps off the Hub. `handspike-hub store export-key <file>` writes it, with mode 0600, and refuses a file that exists. It writes only the key the database records, so it refuses for a database that records none. `handspike-hub store restore-key <file>` puts a recovery key in place as the store key file, and refuses when a store key file exists or when the recovery key is not the key the database records. No command prints the key, takes it as an argument or writes it to a log.

A Hub is rebuilt from a copy of its database and the recovery key. Without the recovery key the store is reset. A rebuilt Hub has no trust file, so it is in the restore hold below.

### Rotation

`handspike-hub store rotate-key` makes a new key and encrypts every entry again under it in one transaction, so the entries never use two keys. It runs only on a store that opens: it refuses in the restore hold, and when the key file is missing or is not the database's. It writes the new key beside the old one first, as `<database>.store-key.next`, and replaces the old file after the transaction commits. A Hub that finds both files keeps the one whose identity the database records and deletes the other, so a rotation that stopped part way ends either done or not started.

A running Hub does the same when the database records an identity other than the key it holds, so rotation needs no restart. An earlier recovery key no longer opens the Hub's database after a rotation. It still opens a copy of the database made before the rotation, and nothing else does. Rotation replaces the store key only: it leaves the trust file as it is, and replacing a Node's credentials is pairing it again.

### The trust count and the restore hold

The trust count is a number that every pairing and every revocation raises by one. It belongs to a lineage, a random identity. The database holds the lineage and the count, and so does the trust file, `<database>.trust`, a file of mode 0600 beside the database. The Hub raises both counts in the transaction that makes the change, and writes the file before it commits.

When the Hub opens its database it compares the two. The Hub is in the **restore hold** when any of these holds:

| Found | What it shows |
|---|---|
| The lineages match and the database's count is below the file's | The database is from before a pairing or a revocation this Hub made. |
| The lineages match and the database's count is above the file's | The trust file is older than the database. |
| The lineages differ | The database is from before a restore that was confirmed, or it is another Hub's. |
| The database records a lineage, and no trust file is there | The Hub was rebuilt, or the file was removed. |
| The database records no key, and a key file or a trust file is there | The database is from before the store existed, or it is new and the files belong to another. |

The Hub compares them again while it holds the database's write lock before it calls a difference a hold, so a pairing that another Hub process is part way through is never taken for a restore.

In the hold every command that opens the database refuses, and names the hold and the command that ends it. `serve` does not start, so the Hub accepts no credential and starts no work. Of the `store` commands, `confirm-restore`, `export-key`, `restore-key` and `reset` still run.

`handspike-hub store confirm-restore` ends the hold. It lists every Node the database holds as paired, with when it was paired, and every Node it holds as revoked. It then gives the database and the trust file a new lineage, and the trust file the database's count, so the two agree and no database copied before the confirmation matches the trust file again, whatever its count. When the database records no key, it records the identity of the key file's, making a key first when no key file is there, and its count starts at zero. On a Hub that is not held it changes nothing, and says so. The operator revokes each Node that was revoked after the database was copied, pairs again each Node paired after it, and starts the Hub.

A write to the trust file that the database's transaction then fails to follow also leaves the two different. The hold that follows is the safe outcome, and `confirm-restore` ends it.

The hold has four limits:

- A Hub that is running compares the two again only at its next pairing or revocation, which refuses in the hold. Until then it serves as it did. A database is restored while the Hub is stopped.
- A database copied before the store existed, opened where no key file and no trust file is, looks like a Hub taking the store for the first time, and is not held. The operator revokes again every Node revoked after that copy, as [ADR-0042](0042-bearer-credentials-and-the-hub-pairs-and-revokes-a-node.md) had the operator do after every restore.
- A restore that puts back the trust file of the same moment with the database is not held, because the two agree. A backup of the database leaves the trust file out.
- The count shows a restore. It is not a defense against someone who can write the database, who can also change the count.

### Moving a Hub that kept Hub credentials in plain form

The migration that adds the store deletes the table of plain Hub credentials. It moves none of them into the store. Dropping the table is not enough: pages the table freed while it shrank still hold credentials, and so does the log. So the Hub then rebuilds the database file and empties its log, and the file holds no Hub credential afterward. No command works on the database until that is done. When another process has the database open and stops it, the command refuses and the next one finishes it.

A Node paired before the migration keeps its Agent and CLI credentials, and the Hub holds no Hub credential for it. The Hub pushes it no run until it is paired again. `node list` shows such a Node as needing to be paired again, and `serve` warns of each when it starts.

A backup made before the migration still holds the Hub credentials of that time. Pairing a Node again replaces all three of its credentials ([ADR-0042](0042-bearer-credentials-and-the-hub-pairs-and-revokes-a-node.md)), so once every Node is paired again those backups hold no credential that still works.

### What stays outside the store

- The Agent's credential store and the CLI's credential file on a Node, and the Hub's SSH key, stay files of mode 0600 that only their account reads. Encrypting one under a key in a file beside it adds no protection, and none of them is in a database backup.
- A password for one apply run ([ADR-0050](0050-authorize-sudo-for-one-apply-run.md)) never enters the store.
- The bootstrap password of an adoption is not an entry yet. [ADR-0033](0033-the-hub-makes-a-machine-a-node-over-ssh.md) has the Hub hold it as a secret, and it becomes an entry with the secrets a declaration names.
- The hashes of the Agent and CLI credentials stay in the database as they are. A hash is not a secret ([ADR-0042](0042-bearer-credentials-and-the-hub-pairs-and-revokes-a-node.md)).

## Consequences

- A backup of the database is an ordinary SQLite file that holds secrets only as ciphertext. The rest of the database must hold no secret value, and tests scan the database, its log and a backup for a synthetic value to check it.
- A copy of the database opens only with the key its entries were encrypted under. An owner who keeps a copy made before a rotation keeps the recovery key of that time with it, or loses that copy's entries.
- Losing the store key file and every recovery key costs a reset: every Node is paired again and every caller gets a new verified setup.
- A rebuilt Hub cannot know which pairings and revocations came after its database was copied. A Hub rebuilt from a database that records a key is held until the operator confirms the restore, and the operator revokes again what was revoked since.
- An earlier consequence of [ADR-0042](0042-bearer-credentials-and-the-hub-pairs-and-revokes-a-node.md) had the operator remember to revoke again after any restore. The hold now stops the Hub until the operator has seen which Nodes the restored database trusts, except for a database copied before the store existed that is opened where no key file and no trust file is.
- The Hub writes the trust file at every pairing and revocation, so the database's folder must stay writable by the Hub's account. It writes the key file only when it makes, rotates or restores the key.

## Considered options

- **The operating system's keystore.** The key is harder to copy off the machine. It needs one adapter for each system, and a macOS login keychain is locked until someone logs in at the desktop, which a Hub that restarts unattended cannot wait for.
- **A passphrase entered when the Hub starts.** Nothing on disk opens the store. The Hub cannot restart with nobody present, and every Node stays disconnected until a person arrives.
- **Encrypting the whole database or each backup file.** It also hides Node names and history. A restore then needs the Hub's own command and the key before the migration runner can read a backup's version, and the entries are the only secrets the database holds.
- **Encrypting the existing Hub credentials in place.** No Node is paired again. Every earlier backup keeps credentials that still work, and the migration runner applies SQL only, so it needs a second mechanism that runs once.
- **Keeping revocations in a list outside the database.** The Hub could apply them after a restore with no operator step. It is a second record of trust to keep consistent with the first, and it does not cover a Node paired again since the backup.
- **Printing the recovery key once when the store is made.** The value then sits in a terminal, a service log or an Orchestrator's transcript.
- **Keeping the trust count in the key file.** One file fewer. The Hub would then rewrite its only copy of the key at every pairing, and a recovery key would carry a count that `restore-key` and rotation each need a rule for.
- **A count with no lineage.** After a confirmed restore the count starts again from the restored database's, so a later restore of another old copy can carry the same count and pass unheld.

## Changelog

- 2026-12-14: The store landed with this record, in `apps/hub/src/store`, so it is accepted. The Hub credentials are its only entries on a shipped Hub. The rig's proof alone makes the trust anchor.
- 2026-12-14: The shipped `serve` serves TLS ([ADR-0053](0053-an-operator-approves-an-agents-pairing-request.md)), so it makes the trust anchor at its first start and keeps it in the store. An approval raises the trust count as pairing did. After `store reset`, each Node is paired again with no `--replace`.
