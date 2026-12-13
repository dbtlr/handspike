---
type: adr
title: "ADR-0028 - Capture redacts credentials and keeps a fingerprint"
description: "Before captured state is recorded, every value under a secret-named key and every value that looks like a credential is replaced by a short fingerprint. op:// references stay readable."
status: superseded
superseded_by: ADR-0048
created: 2026-11-25
modified: 2026-12-12
---
# ADR-0028 - Capture redacts credentials and keeps a fingerprint

## Context

Captured state records the contents of settings files, shell startup files, and global git config, and those files often hold tokens and keys. A secret must not reach recorded state, and a changed secret should still show as drift. Carried over from `hq`, whose code `apps/handspike` holds.

## Decision

Capture redacts before it records. It applies to the parsed settings files of every harness, global git config, and the content of every text file it records: shell startup files, harness instructions files, the global mise config, and files from `files/`.

- **By key.** A value under a key whose name looks secret, such as `token`, `secret`, `password`, `api_key`, `authorization`, `credential`, `private_key`, `bearer`, `cookie`, or `session_key`, is redacted. In text, the same applies to a shell assignment (`export NAME=value`) whose name looks secret.
- **By shape.** Any string that looks like a credential is redacted under any key, and anywhere in a line of text: GitHub tokens, `sk-` style API keys, Slack tokens, AWS access key IDs, 1Password service account tokens, and JWTs.
- **Fingerprint.** A redacted value becomes `<redacted xxxxxxxx>`, the first eight hex digits of its SHA-256, so a changed value still shows as drift.
- **References stay readable.** An `op://` reference names a secret and is not one, so it is kept. A shell value that starts with `$` is kept, because it expands at run time.

Redaction works only by key name and value shape. A secret under an ordinary key name, in a shape the list does not know, is recorded as it is.

## Consequences

- A whole file's hash is taken before redaction, so a change to a secret in a file shows as drift even where the recorded content looks the same.

## Gives way to

- [ADR-0009](0009-the-hub-holds-secrets-and-extensions-declare-them.md). In the rebuild the Hub holds the secrets and delivers their values, so it knows which recorded values are secrets, and secrets are named in the Fleet configuration, not given as `op://` references. ADR-0009 governs how secret values are kept out of recorded state.

## Changelog

- 2026-11-26: Addendum. The copied code this record binds moved when the repository split into the Hub, the Agent, and the CLI: the CLI keeps its commands in `apps/handspike`, and the rest is in `packages/engine`.
- 2026-12-12: Superseded by [ADR-0048](0048-whole-file-capture-keeps-hashes-and-metadata.md). New whole-file observations omit file bodies. The redaction rules still apply to other records.
