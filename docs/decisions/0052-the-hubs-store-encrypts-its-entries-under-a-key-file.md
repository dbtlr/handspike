---
type: adr
title: "ADR-0052 - The Hub's store encrypts its entries under a key file, and a restored database is held"
description: "The Hub keeps each secret as an encrypted entry in its database, under one key in a file beside it. The owner exports that key as the recovery key. A trust count in both places stops a Hub whose database was restored from before a pairing or a revocation."
status: proposed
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

The secrets a declaration names ([ADR-0009](0009-the-hub-holds-secrets-and-extensions-declare-them.md)) become entries of this store when they are built. Nothing outside the Hub reads an entry.

Pairing and revocation write the store in the transaction that changes the Node's other credentials, so the three credentials of a Node still change together.

An entry that does not open is an error, never an absent entry. The message names the entry and what to do, and never a value, a key or a ciphertext.

### The store key

The store key is 32 random bytes in one file beside the database, named for it: `<database>.store-key`. The file is JSON that grows only by adding fields. It holds a format number, the key, the key's identity and the trust count. Its mode is 0600. The Hub sets that mode before it reads the file and refuses a file whose mode it cannot set.

The database records the identity of its key. A Hub that opens a database that records none makes a key when no key file is there, or takes the key file that is there, and records its identity.

The key file is not in the database, so no copy of the database holds it. The store protects a copied database and every backup of it. It does not protect against someone who reads the files of the Hub's account, who has the key file too.

A Hub that needs the store and cannot open it stops with a message that gives the ways out:

| Found | Ways out |
|---|---|
| A database that records a key, and no key file | Restore the recovery key, or reset the store |
| A key file with another key's identity | Move that file away, then restore the recovery key or reset the store |

`handspike-hub store reset --yes` deletes every entry and makes a new key. It refuses while a key file is in place. Every Node must then be paired again, and the Hub makes a new trust anchor, which every caller must be given in a new verified setup.

### The recovery key

The recovery key is a copy of the store key file that the fleet's owner keeps off the Hub. `handspike-hub store export-key <file>` writes it, with mode 0600, and refuses a file that exists. `handspike-hub store restore-key <file>` puts a recovery key in place as the store key file, and refuses when a store key file exists or when the recovery key is not the key the database records. No command prints the key, takes it as an argument or writes it to a log.

A Hub is rebuilt from a copy of its database and the recovery key. Without the recovery key the store is reset. Either way the Hub cannot tell a lost key from a replaced database, so `restore-key` and `reset` each leave the Hub in the restore hold below.

### Rotation

`handspike-hub store rotate-key` makes a new key and encrypts every entry again under it in one transaction, so the entries never use two keys. It writes the new key beside the old one first, as `<database>.store-key.next`, and replaces the old file after the transaction commits. A Hub that finds both files keeps the one whose identity the database records and deletes the other, so a rotation that stopped part way ends either done or not started.

A running Hub reads the key file again when the database records an identity other than the key it holds, so rotation needs no restart. An earlier recovery key opens nothing after a rotation. Rotation replaces the store key only. Replacing a Node's credentials is pairing it again.

### The trust count and the restore hold

The trust count is a number that every pairing and every revocation raises by one. The database holds it, and so does the store key file. The Hub raises both in the transaction that makes the change, writing the file before it commits.

When the Hub opens its database it compares the two. When they differ, or the key file holds no count, the Hub is in the **restore hold**:

| Found | What it shows |
|---|---|
| The database's count is below the file's | The database is from before a pairing or a revocation this Hub made. |
| The database's count is above the file's | The key file is older than the database, as when a recovery key was copied in by hand. |
| The key file holds no count | `restore-key` or `reset` put the key in place. |

In the hold every command that opens the database refuses, and names the hold and the command that ends it. `serve` does not start, so the Hub accepts no credential and starts no work. The `store` commands still run.

`handspike-hub store confirm-restore` ends the hold. It lists every Node the database holds as paired, with when it was paired, and every Node it holds as revoked. It then sets both counts to one above the higher of the two, so a later restore of any earlier database is held again. The operator revokes each Node that was revoked after the database was copied, pairs again each Node paired after it, and starts the Hub.

A write to the key file that the database's transaction then fails to follow also leaves the two different. The hold that follows is the safe outcome, and `confirm-restore` ends it.

The count shows a restore. It is not a defense against someone who can write the database, who can also change the count.

### Moving a Hub that kept Hub credentials in plain form

The migration that adds the store deletes the table of plain Hub credentials. It moves none of them into the store. The Hub overwrites what it deletes, in the database file and its log, so the file holds no Hub credential afterward.

A Node paired before the migration keeps its Agent and CLI credentials, and the Hub holds no Hub credential for it. The Hub pushes it no run until it is paired again. `node list` shows such a Node as needing to be paired again, and `serve` warns of each when it starts.

A backup made before the migration still holds the Hub credentials of that time. Pairing a Node again replaces all three of its credentials ([ADR-0042](0042-bearer-credentials-and-the-hub-pairs-and-revokes-a-node.md)), so once every Node is paired again those backups hold no credential that still works.

### What stays outside the store

- The Agent's credential store and the CLI's credential file on a Node, and the Hub's SSH key, stay files of mode 0600 that only their account reads. Encrypting one under a key in a file beside it adds no protection, and none of them is in a database backup.
- A password for one apply run ([ADR-0050](0050-authorize-sudo-for-one-apply-run.md)) and the bootstrap password of an adoption never enter the store.
- The hashes of the Agent and CLI credentials stay in the database as they are. A hash is not a secret ([ADR-0042](0042-bearer-credentials-and-the-hub-pairs-and-revokes-a-node.md)).

## Consequences

- A backup of the database is an ordinary SQLite file that holds secrets only as ciphertext. The rest of the database must hold no secret value, and tests scan the database, its log and a backup for a synthetic value to check it.
- Losing the store key file and every recovery key costs a reset: every Node is paired again and every caller gets a new verified setup.
- A rebuilt Hub cannot know which pairings and revocations came after its database was copied. It is held until the operator confirms the restore, and the operator revokes again what was revoked since.
- An earlier consequence of [ADR-0042](0042-bearer-credentials-and-the-hub-pairs-and-revokes-a-node.md) had the operator remember to revoke again after any restore. The hold now stops the Hub until the operator has seen which Nodes the restored database trusts.
- The Hub writes the key file at every pairing and revocation, so the file and its folder must stay writable by the Hub's account.

## Considered options

- **The operating system's keystore.** The key is harder to copy off the machine. It needs one adapter for each system, and a macOS login keychain is locked until someone logs in at the desktop, which a Hub that restarts unattended cannot wait for.
- **A passphrase entered when the Hub starts.** Nothing on disk opens the store. The Hub cannot restart with nobody present, and every Node stays disconnected until a person arrives.
- **Encrypting the whole database or each backup file.** It also hides Node names and history. A restore then needs the Hub's own command and the key before the migration runner can read a backup's version, and the entries are the only secrets the database holds.
- **Encrypting the existing Hub credentials in place.** No Node is paired again. Every earlier backup keeps credentials that still work, and the migration runner applies SQL only, so it needs a second mechanism that runs once.
- **Keeping revocations in a list outside the database.** The Hub could apply them after a restore with no operator step. It is a second record of trust to keep consistent with the first, and it does not cover a Node paired again since the backup.
- **Printing the recovery key once when the store is made.** The value then sits in a terminal, a service log or an Orchestrator's transcript.
