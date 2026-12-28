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

Opt in locally with `handspike-agent serve --pairing ./node-a.json --inventory-as user`. The account must match the Node’s configured account. For a different local user the operator must also opt in to `--inventory-sudo`, allowing an existing noninteractive sudo grant to switch to the named unprivileged account. Handspike never changes grants or asks for a password. Only a non-root account can run a task. The Agent announces the OS and opted-in account on each new authenticated connection. The Hub withholds both bundle and inputs unless that announcement matches. The Agent independently checks the request and verifies the effective account before loading any recipe code. A failed switch permits no task. The optional switch uses `/usr/bin/sudo -n -H -u ACCOUNT -- /usr/bin/env BUN_BE_BUN=1 AGENT ...` to run the same worker under a pre-existing authorization. This permits arbitrary code as that user. Never grant it for a privileged account. The ordinary heartbeat requires no recipe access.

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

## Debian 13 packages

Use the `apt` recipe in `examples/inventory` on Linux Nodes running Debian 13. Give each matching group a `packages` array, for example `{"packages":["curl","libc6:amd64"]}`. A bare package name selects the native architecture or an architecture-independent package. Name a foreign architecture explicitly. The recipe reads the local dpkg database and apt indexes as the opted-in non-root account. It never refreshes package lists, installs software or calls sudo. It has no change or upgrade commands.

Run `handspike inventory --state ./hub --recipe apt --refresh` to observe the Node. Omit `--refresh` to read the saved result. The MCP inventory tool takes the same recipe name. To interpret either answer, check the latest attempt, the age of the last complete observation and the age of the indexes separately.

- Each package row has a `name:architecture` key, `name`, `architecture`, `selected`, `installed`, `held` and `status`. Use the dpkg architecture, including `all`, for known packages. For a missing selection the architecture describes what was requested, with bare names resolved to the native architecture. Include undeclared installations. Residual configuration alone is not an installation. Show an unfinished or damaged dpkg record separately from a clean installation or an absent selection. Only report a selection as missing after a complete enumeration.
- `version` is the recorded dpkg version when known, even for an unfinished package. `candidate` is the version apt policy selects locally when known. A hold can coexist with a newer candidate. Compare versions using Debian ordering. A newer candidate is evidence of an offer in the cached data, never proof that an upgrade can run.
- The `indexes` row summarizes local binary package indexes. Show the time checked, the oldest available index file modification time when known, and whether expected indexes are present, missing or could not be checked. Keep repository addresses, native errors and local paths private. Missing indexes can leave apt reporting only the installed version. A lookup failure or incomplete index evidence leaves upgrade availability unknown without discarding installed evidence. File dates do not establish when a refresh last succeeded or whether a remote repository is reachable. Compare them with the observation time to spot old data. Neither a heartbeat nor a new inventory request updates the files.
- If the installed set cannot be read completely, report a partial observation with a public note or a failed attempt. A failed refresh, including a disconnect, and a partial observation both preserve `lastComplete`. Check `historical` before using it. A complete installed set can still have missing or old index evidence.
