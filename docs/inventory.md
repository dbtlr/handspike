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

A selector matches any listed tag or Node, narrowed by OS. Omitting both lists selects every Node on the specified OS. An omitted selector matches all. Reject empty selector lists, unknown selector fields and unknown Node references. Apply the recipe selector first. Send each selected Node a map of just the matching group names to their inputs. No matching groups gives an empty map. Never infer absence or removal from bad configuration.

Opt in locally with `handspike-agent serve --pairing ./node-a.json --inventory-as user`. The account must match the Node’s configured account. For a different local user the operator must also opt in to `--inventory-sudo`, allowing an existing noninteractive sudo grant to switch to the named unprivileged account. Handspike never changes grants or asks for a password. A missing opt-in, mismatched OS or account, or unsuccessful switch permits no task. The ordinary heartbeat requires no recipe access.

**Trust boundary.** Opting in trusts the Hub and its fleet authors to run TypeScript with that account’s permissions. A separate process keeps work off the heartbeat loop. It is not a sandbox. No private keys, pairing metadata or operator credentials are task inputs. Only use trusted workspaces and accounts. Keep secrets out of workspace files and public results. The example reads Homebrew. It never installs, upgrades, pins or removes a package.

```sh
handspike inventory --state ./hub --recipe homebrew
handspike inventory --state ./hub --recipe homebrew --refresh
```

The same command is available through `handspike mcp` with the same arguments, access and structured answer. Only a Hub operator can query or refresh. The caller selects a configured recipe by name, never a source path, arbitrary command, account or code body. Invalid configuration or failure to build the requested recipe fails the request. One unavailable Node cannot erase another Node’s answer.

## Recipe contract

An external module exports one default named inventory task. Its name is the configured recipe name plus `.inventory`. Use the public `defineInventory` helper from `@handspike/api/recipe.js` with the workspace’s Zod schemas. The Hub bundles the selected entry point and its local dependencies with Bun. Use self-contained modules and Bun or Node built-ins. No package installation on a refresh. The Hub never runs the recipe to read cached evidence.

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
    key: z.string(),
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

The reader returns `{ coverage: 'complete' | 'partial', rows: [...] }`. A row needs a stable nonempty string key, unique within the installation. The default key field is `key`. A view may choose another ID, title, column labels and details from the typed row. Labels are display metadata. CLI JSON and MCP preserve the fields and values. A new public field must reach both unchanged. Neither tool needs a manager-specific renderer.

Homebrew discovery and native version rules belong in this external example. Find existing macOS and Linux installations outside the interactive PATH. Report a missing manager explicitly. Compare requested kind and name with actual formulae, casks and taps. Keep multiple installed versions, pins and available candidates separate. A failed offer lookup leaves installation evidence usable and availability unknown. An available update on a pinned item must explain the hold. Report the time of each native reading, with a separate lookup time for offers. Availability means what the manager’s metadata showed at that check. It does not prove the upstream catalogue is fresh.

## Evidence and delivery

Resolve the target list from the configuration, including unpaired or disconnected Nodes. Bind each invocation to the current authenticated connection, a unique request ID and a revision of the bundle and effective inputs including account and platform. Accept a result only for its outstanding invocation. Bound task time and message size. On a disconnect, timeout or replacement, leave the read incomplete. A later refresh can try again. No durable workflow or automatic execution on reconnect is needed here.

Return one entry per selected Node with its identity, current connection and latest read outcome. Distinguish never observed, refused, failed, partial and complete, including complete with zero rows. Return the last successful evidence with its own revision, view and Hub receipt time. Flag a changed revision. A failed refresh, partial result or Hub restart must preserve the previous complete snapshot as historical. Match rows by stable key. Show changed observations without inferring an actor from a version difference. Repeated reads cannot duplicate a resource. Keep task exceptions, raw process output, private state and inputs out of the response and evidence store.

Prove the boundary on disposable macOS and Linux guests with real Homebrew, a changed external recipe, identical binaries, a disconnected Node and a Hub restart. Check that cached reads execute nothing, an explicit refresh reaches only selected and opted-in Nodes, and selection can be checked separately from what the guests actually have installed.
