# Read an external inventory

The operator asks once for the installations of one recipe. Reading the Hub cache is the default. An explicit refresh requests new observations through the Agents already connected to that Hub. The recipe lives in a separate workspace. Adding a recipe or changing a row needs no Handspike build.

## Operator contract

Start the Hub with `handspike-hub serve --state ./hub --fleet ./fleet`. A Hub without a fleet still supports pairing and status. Keep the workspace separate from the private Hub directory. The workspace contains `fleet.json` and one TypeScript entry point per recipe in `recipes/<name>.ts`. Use lowercase DNS labels for recipe and Node names.

```json
{
  "nodes": {
    "node-a": { "os": "darwin", "tags": ["dev"], "account": "user" },
    "node-b": { "os": "linux", "tags": ["dev"], "account": "builder" },
    "node-c": { "os": "linux", "tags": ["service"], "account": "service" }
  },
  "recipes": {
    "homebrew": {
      "on": { "tagsAny": ["dev"] },
      "groups": {
        "common": { "input": { "formulae": ["gh"] } },
        "mac": { "on": { "os": "darwin" }, "input": { "casks": ["example-app"] } },
        "build": { "on": { "nodes": ["node-b"] }, "input": { "formulae": ["mise"] } }
      }
    }
  }
}
```

A selector matches any listed tag or Node, narrowed by OS. Omitting both lists selects every Node on the specified OS. An omitted selector matches all. Reject empty selector lists, unknown selector fields and unknown Node references. Apply the recipe selector first. Send each selected Node a map of just the matching group names to their inputs. No matching groups gives an empty map. Never infer absence or removal from bad configuration. The optional `timeZone`, `settings` and `schedules` fields belong to [tasks](tasks.md).

Opt in locally with `handspike-agent serve --pairing ./node-a.json --inventory-as user`. The account must match the Node’s configured account. For a different local user the operator must also opt in to `--inventory-sudo`, allowing an existing noninteractive sudo grant to switch to the named unprivileged account. Handspike never changes grants or asks for a password. Only a non-root account can be chosen here. A marked action runs as root only through the [separate approval on the Node](privileged.md). The Agent announces the OS and opted-in account on each new authenticated connection. The Hub withholds both bundle and inputs unless that announcement matches. The Agent independently checks the request and verifies the effective account before loading any recipe code. A failed switch permits no task. The optional switch uses `/usr/bin/sudo -n -H -u ACCOUNT -- /usr/bin/env BUN_BE_BUN=1 AGENT ...` to run the same worker under a pre-existing authorization. This permits arbitrary code as that user. Never grant it for a privileged account. A change that needs root has [its own path](privileged.md). The ordinary heartbeat requires no recipe access.

**Trust boundary.** Opting in trusts the Hub and its fleet authors to run TypeScript with that account’s permissions. A separate process keeps work off the heartbeat loop. It is not a sandbox. No private keys, pairing metadata or operator credentials are task inputs. Only use trusted workspaces and accounts. Keep secrets out of workspace files and public results. The Homebrew inventory and planning tasks only read. The separate [reviewed apply](changes.md) can install and remove items, and [tasks](tasks.md) can upgrade them.

```sh
handspike inventory --state ./hub --recipe homebrew
handspike inventory --state ./hub --recipe homebrew --refresh
```

The same command is available through `handspike mcp` with the same arguments, access and structured answer. Only a Hub operator can query or refresh. The caller selects a configured recipe by name, never a source path, arbitrary command, account or code body. The Hub rereads the workspace and bundles the entry on each query to check the revision. A broken workspace or bundle fails a refresh before dispatch. A cached read returns the saved target list and dated evidence with a workspace warning in that case. An unknown recipe with no saved evidence is an error. A valid configuration determines the current targets. One unavailable Node cannot erase another Node’s answer.

## Recipe contract

The module’s default export is its inventory task. The configured recipe name identifies it. Use the public `defineInventory` helper from `@handspike/api/recipe.js` with the workspace’s Zod schemas. Install the SDK and Zod in the author’s workspace before use. Pack `packages/api` with `bun pm pack` and install the tarball alongside Zod 4 in the external project. This supplies runtime imports and editor types without a link to the checkout. Use static imports of local modules, installed dependencies and Bun or Node built-ins. The Hub checks the fleet structure and uses Bun to bundle the entry and dependencies as one ESM source file targeting Bun, with macros disabled. It never evaluates the recipe. The Agent runs the bundle with its own executable in a separate process, without a separate Bun installation. Only the Node validates the typed inputs and rows. An invalid group or result fails that Node’s read. No dependencies are installed on refresh.

The worked excerpt for `recipes/homebrew.ts` uses a local native reader. The reader returns public rows and a coverage indication. The helper validates each selected group before invoking the reader and validates each row before publishing the result.

```ts
import { defineInventory } from '@handspike/api/recipe.js'
import { z } from 'zod'
import { readBrew } from './native'

export default defineInventory({
  input: z.strictObject({
    formulae: z.array(z.string()).optional(),
    casks: z.array(z.string()).optional(),
    taps: z.array(z.string()).optional(),
  }),
  row: z.strictObject({
    key: z.string().min(1),
    installed: z.boolean(),
    name: z.string(),
    kind: z.enum(['formula', 'cask', 'tap']),
    versions: z.array(z.string()),
    observedAt: z.iso.datetime(),
    offer: z.enum(['current', 'available', 'unknown', 'not-applicable']),
    offerCheckedAt: z.iso.datetime().optional(),
    candidate: z.string().optional(),
    pinned: z.string().optional(),
    reason: z.string().optional(),
    selected: z.boolean(),
  }),
  view: {
    id: 'key',
    title: 'name',
    columns: { versions: 'Installed', candidate: 'Candidate', offer: 'Availability' },
    details: { pinned: 'Pinned at', reason: 'Reason' },
  },
  async run(groups) {
    return readBrew(Object.values(groups))
  },
})
```

The reader returns `{ coverage, observedAt, rows, note? }`. The UTC observation time applies even to zero rows. Coverage concerns the installed set. Use `complete` for a successful enumeration and `partial` for an incomplete one. Partial readings require a short, safe public note. For missing Homebrew, return partial with no rows and a note saying so. A row needs a stable nonempty string key, unique within the installation. The default key field is `key`. A view may choose another ID, title, column labels and details from the typed row. Labels are display metadata. CLI JSON and MCP preserve the fields and values. A new public field must reach both unchanged. Neither tool needs a manager-specific renderer.

Homebrew discovery and native version rules belong in this external example. Find existing macOS and Linux Homebrew prefixes outside the interactive PATH. Report a missing manager explicitly. Return the union of requested and installed items by kind and full name. Mark an item selected when a matching group names it. Include absent selected items with installed false and no versions after complete enumeration. Never infer absence from partial enumeration. Taps report presence with an empty version list. Keep multiple installed versions, pins and available candidates separate. A failed offer lookup leaves complete installed evidence usable and availability unknown. So does an item that Homebrew omits from its metadata, such as one from an untrusted tap. An available update on a pinned item must explain the hold. Report the time of each native reading, with a separate lookup time for offers. Availability means what the manager’s metadata showed at that check. It does not prove the upstream catalogue is fresh.

## Evidence and delivery

Resolve targets from configuration, including unpaired Nodes. Send only after an authenticated heartbeat. Bind each invocation to the current connection, a unique request ID and a revision identifying the bundle and effective inputs including account and platform. Accept only the matching outstanding reply. Bound duration and message size. No automatic execution on reconnect.

The operator answer contains the recipe name, entries and an optional workspace warning. Each entry has this shape. Times are UTC. A reading includes its public rows and optional view, observation time, revision and Hub receipt time.

```ts
type Entry = {
  node: string
  connection: {
    status: 'unpaired' | 'unreported' | 'connected' | 'disconnected'
    lastSeen: string | null
  }
  revision: string
  latest: null | {
    outcome: 'complete' | 'partial' | 'failed' | 'refused'
    at: string
    revision: string
    reason?: string
    partial?: Reading
  }
  lastComplete: Reading | null
  historical: boolean
}
```

A null latest means never attempted. Unpaired and unreported Nodes have null lastSeen. Refreshing an unavailable Node, a timeout, a lost or replaced connection or an execution failure records failed. Missing opt-in and mismatched local authority record refused. Preserve the prior complete snapshot in each case. A partial result goes in latest.partial, even on the first read. A complete result replaces the prior rows by stable key and clears any partial result. Both slots survive Hub restart. Last complete evidence is historical if a later attempt did not complete, the revision changed or the workspace cannot establish the current selection. Restart alone changes no evidence.

For example, a selected Node that has never paired or been queried has this entry (revision abbreviated).

```json
{"node":"node-b","connection":{"status":"unpaired","lastSeen":null},"revision":"a12…","latest":null,"lastComplete":null,"historical":false}
```

Compare consecutive reads to observe a local change. No actor is inferred. Keep raw inputs, exceptions, command output and private state out of results and evidence. Verify selection separately in a resolver test comparing exact requested kinds and names. Prove native reads on disposable macOS and Linux guests, then change the external recipe on the same binaries. Include a disconnected Node and a Hub restart. Check that cached reads execute no task and mismatched or unselected Nodes receive no bundle.

## Debian and Ubuntu packages

Use the `apt` recipe in `examples/inventory` on Debian 13 and Ubuntu 26.04 LTS. Its readings match apt and dpkg on arm64 test machines of both releases. The recipe does not check which release it runs on. On any other release with apt and dpkg it makes the same reads and reports what they return, but the result has not been compared with the native tools there. Without dpkg it returns a partial observation that says it cannot read the package database.

Put a `packages` array in each group's input, for example `"base": {"input":{"packages":["curl","libc6:amd64"]}}`. Use a bare package name or add a concrete architecture. The example rejects `:native`, `:all` and architecture wildcards such as `:any`, `:linux-any` and `:any-amd64`. The recipe reads the local dpkg database and apt indexes as the opted-in non-root account. Reading the inventory never refreshes package lists, installs software or calls sudo. The recipe can also [change packages after a review](changes.md#debian-and-ubuntu-policy-in-the-example).

Run `handspike inventory --state ./hub --recipe apt --refresh` to observe the Node. Omit `--refresh` to read the saved result. The MCP inventory tool takes the same recipe name. Check the latest attempt, the age of the last complete observation and the index dates separately.

### Read a package row

The stable key is `name:architecture`. Bare names and explicit native names select the same row. An architecture-independent package keeps the native architecture in its key even when installed, and reports `all` in its `architecture` field. A foreign architecture has its own key and needs an explicit selection. A missing row's architecture describes the request. Overlapping groups produce one row per key.

Each row reports the name, architecture, whether a group selected it (`selected`), the dpkg hold (`held`) and the recorded `version` when known. Include dpkg records even for packages that no group selects. Ignore names dpkg knows only as dependency placeholders. A selected placeholder still reads as missing. A hold on an absent package counts even without a recorded architecture. In that case use the native architecture for selection and the key. Only a clean `installed` record has `installed: true`. Interpret `status` as follows.

| Status | Meaning |
| --- | --- |
| `installed` | dpkg reports `ok installed`, including held packages. |
| `missing` | No matching record after complete enumeration. |
| `not-installed`, `config-files` | dpkg records an absent package or residual configuration. A retained version is historical. |
| `unpacked`, `half-installed`, `half-configured`, `triggers-awaited`, `triggers-pending` | Work is unfinished. |
| `reinstreq` | dpkg requires reinstallation. This flag takes precedence over the package state. |

The `candidate` is apt's local policy choice when known. The recipe compares it with the installed version in Debian order. An `offer` of `available` means a newer indexed candidate, even if held. A hold can prevent the upgrade. So can phasing: Ubuntu releases some updates to a share of machines at a time, and `apt-get upgrade` defers one until this machine's turn. The candidate and the offer do not show that. A `current` result means the indexed candidate matches the installed version. A lower candidate, a lookup failure or a candidate backed only by dpkg status leaves the offer `unknown`. Missing or uncertain index coverage makes offers unknown for all installed packages, even where a candidate is shown. Other package states report `not-applicable`.

### Check the indexes

The `indexes` row shows the time checked and the oldest and newest available binary index file modification times. Its status is `present` when every required active binary index is present, `missing` when any are absent or none are required, and `unknown` when the check fails. The recipe ignores disabled sources and unrelated files. Repository addresses, native errors and local paths stay private.

- A missing index counts against coverage unless the local Release metadata shows that apt skips it. This includes unsupported architectures and zero-byte indexes. If the Release names both architecture and component and supplies checksums but omits the index entirely, apt treats it as empty. A listed nonempty index still counts as required.
- Ubuntu's `backports` suite often has empty components, and the recipe skips their zero-byte indexes.
- A foreign architecture that the source advertises but does not serve leaves its indexes missing. Ubuntu's main archive does this for `armhf`.
- Some repositories publish a separate `binary-all` index for architecture-independent packages. The recipe expects that file when the Release advertises `all`, lists a nonempty index and does not opt out of separate `Packages` files through `No-Support-for-Architecture-all`. Debian stable and Ubuntu normally include those packages in each architecture's index.
- Apt can still read a retained index for an architecture the source no longer supports. The recipe counts a file apt uses and includes its date in the range.

Old file dates are normal for unchanged suites, such as Debian stable or the release pocket of Ubuntu. The dates describe the local files. They cannot establish when a refresh last succeeded or whether a remote source is reachable. Neither a heartbeat nor an inventory request updates the files.

An incomplete dpkg enumeration produces a partial observation with a public note or a failed attempt. Neither result asserts that a selection is missing. Both preserve `lastComplete`, as does a failed refresh during a disconnect. Check `historical` before using saved data. A complete installed set can still have missing or old index evidence.
