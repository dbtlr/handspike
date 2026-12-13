---
type: adr
title: "ADR-0048 - Whole-file capture keeps hashes and metadata"
description: "The Agent records a hash and metadata for a managed file. Other records still redact sensitive values."
status: accepted
created: 2026-12-12
modified: 2026-12-12
---
# ADR-0048 - Whole-file capture keeps hashes and metadata

## Context

The Hub compares a managed file with its declaration to plan changes. A copy of the file in the state-shift log can reveal sensitive text whenever a redaction rule misses a value. The Hub can compare hashes without retaining that text.

## Decision

This decision replaces [ADR-0028](0028-capture-redacts-credentials-and-keeps-a-fingerprint.md).

**Whole files.** The Agent records a declared path and whether it exists. For a regular file it reads in full, it records the SHA-256 of the original bytes, size and permissions, including whether the file is executable. It leaves the file body out of every new observation, even for ordinary text. A file beyond the capture limits keeps its size and has no hash. The Hub cannot assume such a file is safe to replace. A link keeps its target and target hash. Capture records other entry types as such.

The Agent logs this observation and the Hub uses it for planning. Older entries may contain redacted text. Replay preserves their original bytes and history under [ADR-0043](0043-the-agent-reports-its-state-shift-log-and-the-hub-answers-with-what-it-holds.md). Planning does not depend on that text.

**Other records.** The following redaction rules still apply to structured values and text recorded outside whole-file capture, including operation detail under [ADR-0031](0031-the-hub-plans-and-pushes-runs-of-operations.md).

- **By key.** A value under a key whose name looks secret, such as `token`, `secret`, `password`, `api_key`, `authorization`, `credential`, `private_key`, `bearer`, `cookie`, or `session_key`, is redacted. In text, the same applies to a shell assignment (`export NAME=value`) whose name looks secret.
- **By shape.** Any string that looks like a credential is redacted under any key, and anywhere in a line of text: GitHub tokens, `sk-` style API keys, Slack tokens, AWS access key IDs, 1Password service account tokens, and JWTs.
- **Fingerprint.** A redacted value becomes `<redacted xxxxxxxx>`, the first eight hex digits of its SHA-256, so a changed value still shows as drift.
- **References stay readable.** An `op://` reference names a secret and is not one, so it is kept. A shell value that starts with `$` is kept, because it expands at run time.

Redaction works only by key name and value shape. A secret under an ordinary key name, in a shape the list does not know, is recorded as it is.

## Consequences

- Changing any byte, including one in a sensitive value, changes the file hash used for drift checks.
- New capture history cannot show the old lines of a file. The Agent still backs up what it replaces or removes. The desired content still travels in the operation that writes it.

## Gives way to

- [ADR-0009](0009-the-hub-holds-secrets-and-extensions-declare-them.md). In the rebuild the Hub holds the secrets and delivers their values, so it knows which recorded values are secrets, and secrets are named in the Fleet configuration, not given as `op://` references. ADR-0009 governs how secret values are kept out of recorded state.
