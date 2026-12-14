---
type: adr
title: "ADR-0009 - The Hub holds secrets, and declarations name the ones they need"
description: "The Hub's own encrypted store is the source of truth for secrets. A declaration names the secrets it needs, and nothing outside the Hub queries the store."
status: proposed
created: 2026-11-24
modified: 2026-12-14
---
# ADR-0009 - The Hub holds secrets, and declarations name the ones they need

## Context

`fleet` resolved secrets from an outside password manager on its controlling machine. The automation account there could read secrets and not create them, so each new secret had to be created from another machine. Many of the secrets were ones the fleet made up itself, such as passwords between its own services.

## Decision

The Hub is the source of truth for secrets that declarations name and keeps them in its own encrypted store. The Fleet configuration holds only names, never values.

- Secrets are written through handspike. The Hub generates the ones the fleet makes up, and a person enters outside keys once.
- Agents receive secret values over the paired connection when they apply. Values stay out of logs and out of recorded state.
- A declaration names the secrets it needs, and handspike supplies them. Nothing outside the Hub queries the store. `doctor` reports a declaration that lacks a required secret, and the operator provides one or links it to an existing shared secret.
- Recovery passwords, which a person must read when the fleet is down, are also copied somewhere reachable without the fleet.
- The store is backed up encrypted, with a recovery key the fleet's owner holds.

An operator's sudo password for a single apply run ([ADR-0050](0050-authorize-sudo-for-one-apply-run.md)) never enters this store. No declaration can name it or request it from the Hub.

The native store may later become a local projection of an upstream source of truth.

## Considered options

- **An outside secret manager as the source of truth.** It avoids writing storage code, and every release then depends on that service being reachable and on its limits.
- **Encrypted secret values in the Fleet configuration.** History and backup come with git, and old ciphertext stays in history after a key is rotated.
- **Letting extensions read any secret.** One extension's defect would expose every secret.

## Consequences

- The Hub already reaches every Node, so holding the secrets adds no new exposure. The new risk is loss, which the backup and the outside copy of recovery passwords cover.

## Changelog

- 2026-12-01: Until this record's encrypted store exists, the Hub keeps the credential it presents to each Agent in its database in plain form, behind one interface the store will take over ([ADR-0042](0042-bearer-credentials-and-the-hub-pairs-and-revokes-a-node.md)). Moving it into the store comes before a fleet relies on the Hub.
- 2026-12-11: There are no extensions, so a declaration names the secrets it needs, from [ADR-0047](0047-the-core-owns-primitives-lanes-and-composition-never-policy.md).
- 2026-12-13: The store excludes one-run sudo authorization. See [ADR-0050](0050-authorize-sudo-for-one-apply-run.md).
- 2026-12-14: [ADR-0052](0052-the-hubs-store-encrypts-its-entries-under-a-key-file.md) sets how the store encrypts, what unlocks it and how it is recovered. It holds the Hub credentials and the Hub's trust anchor. No declaration names a secret yet, and the Hub delivers none to a Node.
