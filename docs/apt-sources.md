# Review an apt source before installing its packages

On Debian 13 and Ubuntu 26.04, use two reviews. First review which repository to trust and the public keys that may sign it. After apt has checked the signature and refreshed its indexes, review the [package transaction](changes.md#what-each-step-means). Adding a source affects **every** user of apt on the Node. Its packages can become candidates for other tools, including automatic updates. A source's key cannot sign for another source through this declaration, but this is no restriction on the package names it can publish.

## Declare the source

Keep the public keys with the declaration in the fleet workspace. In an apt group's input, alongside the required `packages` array (which can be empty), put an optional `sources` array. Each entry has these fields.

| Field | What to supply |
| --- | --- |
| `name` | A stable lowercase name such as `tools`. Start with a letter and use letters, digits and hyphens. |
| `uri` | A public HTTPS repository base URL without credentials, query or fragment. For a local test server use HTTP on 127.0.0.1. |
| `suite` | One distribution name, such as `trixie`, `resolute` or `any-version`. |
| `components` | A nonempty list of component names such as `["main"]`. |
| `architectures` | A nonempty list of concrete architectures enabled on the Node, such as `["amd64"]`. |
| `keys` | One ASCII-armored OpenPGP public key block containing all the allowed certificates. Encode line breaks as `\n` in JSON. Never include a private key. |

For example, model Docker with suite `trixie` and component `stable`, Tailscale with `trixie` and `main`, PostgreSQL with `trixie-pgdg` and `main`, or a release-independent repository with `any-version` and `main`. Use the actual URI, suite, architecture and public keys for that Node. Verify the primary fingerprints independently with the publisher. No command downloads keys.

Give each selected source one name and one definition. Reserve the recipe's `handspike-<name>.sources` files under `/etc/apt/sources.list.d` for it. Do not declare a repository that apt already reads through another entry. The recipe does not take over other files. It refuses conflicting declarations, unrecognized files at its destinations and unexpected changes to a source it manages. Do not edit these files by hand or run another writer during an apply. Keep the source selected. Removing it or replacing its location, suite, components or architectures is unsupported and stops the plan. A package handback never changes repository trust.

## Read the plan and apply it

1. Make `gpg` available on the Node to read public key fingerprints. Locally [approve the bundle](privileged.md#approve-a-bundle) with `--action source` in addition to the package actions. Only an approved privileged apply may change a source. Changing just the declaration or keys requires a new plan and leaves the code approval intact.
2. Run `handspike plan --state ./hub --recipe apt --node node-a`. While a source needs work, a normal plan proposes just one privileged `source` step, identified by `source/<name>`. Review the URI, suite, components, architectures, current and proposed full primary fingerprints, added and removed fingerprints and the digest of the proposed material. The digest can change even if the fingerprints stay the same. For a rotation, include both keys during the overlap and review a second change to retire the old one when the new one signs the repository.
3. Run `handspike apply --state ./hub --recipe apt --plan <id>` for the reviewed plan. The recipe checks the inputs and local state again, writes a deb822 source with its own inline `Signed-By` keys and refreshes just that source. It leaves unrelated sources, keys and their indexes alone. Inventory, planning and upgrade tasks never write trust material.
4. Check `handspike history --state ./hub --recipe apt --node node-a`. A verified source step requires the reviewed file and a successful authenticated refresh with the requested package indexes. Repeat the review for any further sources. Only then can a new plan propose package changes. The source plan never authorizes an install.

## Recover from a failed or interrupted refresh

An apply may leave a source active even when refresh fails. The Node records pending work before changing the file. Handspike blocks package changes while that work is unresolved, even with old indexes on disk. Other apt users can still see the source. Check the source, the publisher's signing key and connectivity. Fix the cause, then preview again and review the retry or corrected keys. An ordinary `apt-get update` alone cannot clear the pending work. If the file differs from both recorded states, restore the exact recorded file before retrying. Do not delete the recipe's records to bypass a failure.

After a disconnect, Handspike can confirm a completed step from the reviewed file and recorded successful refresh. It never treats the file alone as success. A changed declaration, key or unexpected local state invalidates outstanding authority. Review a fresh plan before continuing. As with package changes, a confirmed observation alone does not identify who made it.
