- Remove `builds` from the declaration `handspike-hub node adopt` reads: adoption takes the Agent's build for the machine from the Hub's builds folder.

### Migration

**Affected surface.** Declaration files for `handspike-hub node adopt` that name `builds`.

**Why.** The Hub keeps the Agent's and the CLI's binaries at its version in one builds folder, which the update call, the reinstall over SSH, and adoption all read.

**Before and after.** The declaration names no builds; the binaries sit in the builds folder under the Hub's version:

```sh
handspike-hub node adopt --declaration node-a.json
mkdir -p builds/0.1.0 && cp handspike-agent-linux-x64 handspike-linux-x64 builds/0.1.0/
handspike-hub node adopt --declaration node-a.json --builds builds
```

**Steps.**

1. Remove `builds` from each declaration file.
2. Put the Agent's build for each target, as `handspike-agent-<target>`, and the CLI's, as `handspike-<target>`, in a folder named for the Hub's version inside the builds folder.
3. Give that builds folder to `node adopt` and `serve` with `--builds`, or put it at `builds` beside the Hub's database.

**Validation.** Run `handspike-hub node adopt` and check that each operation completes.
