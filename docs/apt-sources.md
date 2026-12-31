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

Give each selected source one name and one definition. Reserve the recipe's `handspike-<name>.sources` files under `/etc/apt/sources.list.d` for it. The plan stops if another apt entry uses the same Release file. For example, the suite `stable` at `https://example.com/tools` shares its Release file with a flat entry at `https://example.com/tools/dists/stable/` with suite `/`. Two entries that differ only in their use of HTTP or HTTPS also conflict. Duplicate warnings for unrelated repositories do not stop the plan. Conflicting signing keys for one repository can prevent apt from reading the entire source list. The recipe does not take over other files. It refuses conflicting declarations, unrecognized files at its destinations and unexpected changes to a source it manages. Leave these files to the recipe except for the recovery procedure below. Never run another writer during an apply. Keep the source selected. Dropping it stops a normal plan. After the first successful verification, changing the URI, suite, components or architectures also stops a normal plan. Key rotation remains available.

A plan with `--hand-back` still releases deselected packages even if a source is pending or deselected. It shows no source step and changes neither source files nor source records.

## Read the plan and apply it

1. Make `gpg` available on the Node to read public key fingerprints. Locally [approve the bundle](privileged.md#approve-a-bundle) with `--action source` in addition to the package actions. Only an approved privileged apply may change a source. Changing just the declaration or keys requires a new plan and leaves the code approval intact.
2. Run `handspike plan --state ./hub --recipe apt --node node-a`. While a source needs work, a normal plan proposes just one privileged `source` step, identified by `source/<name>`. Review the URI, suite, components, architectures, current and proposed full primary fingerprints, added and removed fingerprints and the digest of the proposed material. The digest can change even if the fingerprints stay the same. For a rotation, include both keys during the overlap and review a second change to retire the old one when the new one signs the repository.
3. Run `handspike apply --state ./hub --recipe apt --plan <id>` for the reviewed plan. The recipe checks the inputs and local state again, writes a deb822 source with its own inline `Signed-By` keys and refreshes just that source. It leaves unrelated sources, keys and their indexes alone. Inventory, planning and upgrade tasks never write trust material.
4. Check `handspike history --state ./hub --recipe apt --node node-a`. A verified source step requires the reviewed file and a successful authenticated refresh that accounts for every requested package index. At least one requested index must be present. Apt can skip an empty index. For each missing index, the signed Release metadata must list that exact `Packages` path with a size of zero. Repeat the review for any further sources. Only then can a new plan propose package changes. The source plan never authorizes an install.

## Recover from a failed or interrupted refresh

An apply may leave a source active even when refresh fails. The Node records pending work before changing the file. Handspike blocks package changes while that work is unresolved, even with old indexes on disk. Other apt users can still see the source. Check the source, the publisher's signing key and connectivity. Fix the cause, then preview again and review the retry or corrected keys. If the source has never verified, you can also correct its URI, suite, components or architectures under the same name. Each correction needs a fresh review. A failed key rotation on a previously verified source does not reopen those fields. An ordinary `apt-get update` alone cannot clear the pending work. Do not delete the recipe's records to bypass a failure.

If a source file has drifted, stop other writers and investigate the change. Each root-owned record under `/var/lib/handspike-apt/<name>.json` holds the exact deb822 text of the most recent reviewed write in `file`, including on the first attempt. While a write is pending, the recipe also recognizes the state immediately before that write, which can be an absent file. If neither matches, have an administrator on the Node check the recorded source and keys against the review. To restore the reviewed file for `tools`, run the following as root in an empty private directory after checking those contents and the destination. Then preview again. Restoring the file does not mark a pending refresh successful.

```sh
python3 -c 'import json, sys; sys.stdout.write(json.load(sys.stdin)["file"])' < /var/lib/handspike-apt/tools.json > tools.sources &&
  install -o root -g root -m 0644 tools.sources /etc/apt/sources.list.d/handspike-tools.sources
```

After a disconnect, Handspike can confirm a completed step from the reviewed file and recorded successful refresh. It never treats the file alone as success. A changed declaration, key or unexpected local state invalidates outstanding authority. Review a fresh plan before continuing. As with package changes, a confirmed observation alone does not identify who made it.
