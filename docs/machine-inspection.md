# Inspect a machine and read its inventory

Use the [throwaway rig](../packages/test-rig/README.md) for now. The bootstrap
password reaches the Hub on standard input and is in no file. The command
refuses a declaration that holds `bootstrap.password`.

## Before adoption

Run the following on the Hub with an adoption declaration or a smaller JSON file
containing only `address`, `host_keys`, `bootstrap` (its `account`), and
optionally `port` and `needs_facts`. Pipe the bootstrap password to the command
as one line, from a source that keeps it out of the shell's history, such as a
password manager's command line. The command refuses a terminal as its input.

```sh
read-password | handspike-hub node inspect --declaration machine.json
```

`read-password` stands for the command that prints the password.

This returns JSON on stdout. The Hub checks and pins the declared host keys
beside its database. Use `--database` to select the same location as
`serve`. Inspection needs neither a database nor an Agent build and does not
install anything, pair the machine, or save the result as a Node's inventory.

You can go straight to `node adopt`. It inspects automatically as the SSH login
account before the first remote change, and reads the bootstrap password from
standard input the same way. When it pairs the Agent, it approves the Agent's
pairing request itself ([Pair a Node with the Hub](pairing.md)). Its JSON answer includes `inspection`,
either the inventory or an object with an `error` message. A diagnostic failure
alone lets adoption continue. A refused SSH login or a machine that cannot run
the Agent still stops adoption.

## After adoption

```sh
handspike-hub node inventory node-a
handspike-hub node inventory node-a --refresh
```

The first command reads the latest inventory the Hub has for this pairing,
even offline. The second asks the Agent to inspect again and waits for the Hub
service to record the result. It requires a serving Hub and a Node whose Agent
connection is open for calls. A failed refresh exits unsuccessfully. Omit `--refresh`
to see the previous result. Neither command starts an apply.

With a package selection, a supporting Agent also refreshes [package
availability](packages.md#check-before-the-next-interval) on an explicit
request. It waits for the Hub to hold the package observation before
answering success. Read it in `handspike state`. Unavailable candidates
remain unknown. A package capture failure or timeout can fail the request
even if inspection succeeded. Ordinary inventory publications run separately.

The Agent also publishes at startup and at check-ins. The answer wraps
`inventory` with the Hub's `receivedAt` and a `sequence` that orders publications
within this pairing. Compare `inventory.collectedAt` (the collection time) with
`receivedAt` (the Hub's clock). A successful refresh advances the sequence even
if nothing changed. If a whole inspection failed and the Agent reported that
failure, `failedAt` marks the old inventory as historical. A Node without a
successful publication has no inventory to read. If its first inspections failed, the Hub reports the last failure time. Pairing again starts over.

## Read the evidence

- `platform`, `release`, `architecture`, `cpu`, `cores`, `memoryBytes` and
  `disks` describe the machine at inspection time. Each disk reports its mount,
  total capacity and available space in KiB.
- `account` and `groups` identify who ran the checks. The first inspection sees
  the SSH login's environment. Later ones use the Agent's account and service
  environment. Their search paths can differ even for the same account.
- `locations` lists directories checked. `software` includes unfamiliar names
  and keeps distinct paths for the same program. Inspection looks at the
  immediate entries on `PATH`, in common system and user binary directories,
  under `/opt`, in Homebrew Cellars and in standard macOS application folders.
  A directory entry alone does not prove the software works.
- `fullPasswordlessSudo` appears when the Hub [asks for it](fleet-configuration.md#use-full-passwordless-sudo),
  because the Node has work that needs root. It says whether the managed account has
  [full passwordless sudo](fleet-configuration.md#use-full-passwordless-sudo):
  `allowed`, `password-required`, `denied` or `unknown`.
- `issues` names gaps. Each entry in `facts` has a status of `yes`, `no` or
  `unknown`. An unknown answer includes a reason. Where available,
  `lastKnown` gives the previous successful answer and date separately.
  A plan never uses that history to infer presence or absence.

## Select checks

Use the same names in the SSH declaration's `needs_facts` list and in a
[script step](fleet-configuration.md#run-script-steps) under `needsFacts`.
The Hub sends the combined set of checks to the Agent at check-in. Give it
time to receive a changed scope and report again.

| Name | Evidence |
| --- | --- |
| `git` | The system Git reports a version. On macOS the check verifies a selected developer toolchain before trying the system shim. |
| `xcode-tools` | The selected macOS developer directory includes an executable compiler. |
| `homebrew` | An executable launcher and readable supporting files in a known installation tree. Inspection does not launch Homebrew. |
| `program:NAME` | An executable file of that name appears on the inspecting account's `PATH`. The Agent's inspection also looks in `~/.local/bin`. A script step [searches the same folders in another order](fleet-configuration.md#where-a-script-finds-programs). |
| `writable:PATH` | The account can write and search the directory. Use a normalized absolute path or a path under `~/`. |

The first three checks run by default. On macOS every inspection also checks
`writable:/opt/homebrew`. Homebrew can be installed outside `PATH` or owned by
a different account. Check access separately and verify the tool at setup time.

For example, this step needs a reliable answer about a directory before deciding
whether to create it.

```yaml
build-directory:
  needsFacts: ["writable:~/Build Tools"]
  check: |
    test -d "$HOME/Build Tools" && test -w "$HOME/Build Tools"
  apply: |
    mkdir -p "$HOME/Build Tools"
```

A known `no` lets the script run its check and apply. A missing or unknown
answer holds the step and every operation that depends on it. Unrelated
changes can still proceed. Existing capture failures keep their normal rules.

Keep names and paths free of secrets. The diagnostic reads metadata without
running arbitrary commands from the recipe. Each list and the combined set of distinct checks on a Node can contain up to
128 checks and 16 KiB of JSON. If the combined set exceeds either limit, the
Hub warns and omits the additional checks. Default checks and file and key
capture continue. An inspection has a 15-second time limit and a 16 MiB
output limit. Inventory publication has its own 16 MiB bound, separate from
the Agent's ordinary reports.
