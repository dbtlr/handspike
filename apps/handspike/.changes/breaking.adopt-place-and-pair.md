- Change `handspike-hub node adopt` to place and pair the Agent in the one account the declaration names by default: it logs in as that account with the bootstrap password, adds the Hub's key after the account's own authorized keys, and installs the Agent there, with no account of the Hub's, no sudo rule, and nothing run as root. The Hub runs a private copy of its executor in that account, checked against its build before every start and never run as another account. When installing that copy, it removes group write from the account's own `~/.local` and `~/.local/state` folders if they have ordinary permissions such as `0775`, not an access control list or write access for everyone.
- Add `"pattern": "server"` to the declaration `node adopt` reads, which keeps the server pattern: the Hub's own account and sudo rule through the bootstrap account, root's copy of the executor, the LaunchDaemon on macOS, and lingering turned on by root on Linux.
- Add the `state` field to the result of `node adopt`: `reported` once the Agent reported, or `awaiting-first-report` when, on macOS, the account has no desktop session, so the Agent is paired and starts at the account's next login. That case exits 0 at once. The machine becomes a Node only when its Agent reports. A failed operation or report timeout returns `failed` and a nonzero exit.
- Change the Agent's `service install` on macOS, run as an account with no desktop session, to leave the login-session agent in place for launchd to start at the next login, and succeed saying so, instead of failing.
- Treat a macOS Agent waiting for desktop login after a successful reinstall as offline when the update call went unanswered. The Hub retries on its schedule instead of asking the operator to recover the Node.

### Migration

**Affected surface.** All `handspike-hub node adopt` declarations that rely on the previous account or service setup, even when the bootstrap and managed accounts are the same.

**Why.** Making a machine a Node is placing and pairing the Agent in one account; the Hub's own account, its sudo rule, and root's work are a pattern a declaration opts into.

**Before and after.** Previously, every declaration set up a separate Hub account. Now a declaration without `pattern` uses only the managed account. To keep the previous behavior, add `"pattern": "server"` at the top level.

**Steps.**

1. Add `"pattern": "server"` to each declaration that should keep the Hub's own account and root's work.
2. For a Node that is one account, give the bootstrap password of the managed account itself, and leave the pattern out.
3. A Node adopted under one arrangement cannot be adopted again under the other: changing the account the Hub logs in as is an action of its own.

**Validation.** Run `handspike-hub node adopt` and check that each operation completes and `state` is `reported`, or `awaiting-first-report` for a macOS account with no desktop session.
