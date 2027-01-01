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

Give each selected source one name and one definition. Reserve the recipe's `handspike-<name>.sources` files under `/etc/apt/sources.list.d` for it. The plan stops if another apt entry uses the same Release file. For example, the suite `stable` at `https://example.com/tools` shares its Release file with a flat entry at `https://example.com/tools/dists/stable/` with suite `/`. Two entries that differ only in their use of HTTP or HTTPS also conflict. Duplicate warnings for unrelated repositories do not stop the plan. Conflicting signing keys for one repository can prevent apt from reading the entire source list. The recipe does not take over other files. It refuses conflicting declarations, unrecognized files at its destinations and unexpected changes to a source it manages. Leave these files to the recipe except for the recovery procedure below. Never run another writer during an apply. After the first successful verification, changing the URI, suite, components or architectures stops a normal plan. Key rotation remains available. To move to another repository or to stop using one, [replace or retire the source](#replace-or-retire-a-source).

A plan with `--hand-back` still releases deselected packages even if a source is pending or deselected. It shows no source step and changes neither source files nor source records.

## Read the plan and apply it

1. Make `gpg` available on the Node to read public key fingerprints. Locally [approve the bundle](privileged.md#approve-a-bundle) with `--action source` in addition to the package actions. Only an approved privileged apply may change a source. Changing just the declaration or keys requires a new plan and leaves the code approval intact. Removing a source is the separate action `retire`. Add `--action retire` on Nodes where the recipe may also [retire a source](#replace-or-retire-a-source).
2. Run `handspike plan --state ./hub --recipe apt --node node-a`. While a source needs work, a normal plan proposes just one privileged `source` step, identified by `source/<name>`. Review the URI, suite, components, architectures, current and proposed full primary fingerprints, added and removed fingerprints and the digest of the proposed material. The digest can change even if the fingerprints stay the same. For a rotation, include both keys during the overlap and review a second change to retire the old one when the new one signs the repository.
3. Run `handspike apply --state ./hub --recipe apt --plan <id>` for the reviewed plan. The recipe checks the inputs and local state again, writes a deb822 source with its own inline `Signed-By` keys and refreshes just that source. It leaves unrelated sources, keys and their indexes alone. Inventory, planning and upgrade tasks never write trust material.
4. Check `handspike history --state ./hub --recipe apt --node node-a`. A verified source step requires the reviewed file and a successful authenticated refresh that accounts for every requested package index. At least one requested index must be present. Apt can skip an empty index. For each missing index, the signed Release metadata must list that exact `Packages` path with a size of zero. Repeat the review for any further sources. Only then can a new plan propose package changes. The source plan never authorizes an install.

## Replace or retire a source

To stop using a source, drop its declaration from every group. The recipe then removes the source in a reviewed step of its own, `retire`. Before it proposes that step, it checks that no package loses its only supply.

### Which packages need a source

The check covers every installed package that this recipe manages or that a group selects. Such a package needs the source when both of these hold:

- With the source, apt offers the installed version or a newer one from an index.
- Without the source, apt does not.

The recipe asks apt itself, for the exact package and architecture. It reads apt's candidate in a view of the Node's sources that leaves the dropped source out, and again in a view that adds it. Apt applies the pins and priorities of the Node in each view. A version that another source lists, but that apt would not choose, does not count.

Any other source that is active on the Node can supply the package. That includes a source that this recipe does not manage, such as the distribution's own archive. These never prove another supply:

- A source of this recipe whose refresh is unfinished.
- Another source that is dropped at the same time.
- A candidate that comes only from dpkg's record of the installed package.
- A report of apt or dpkg that cannot be read, or two versions that dpkg cannot compare.

The check reads the package lists that are on the Node and refreshes none. The lists of the other sources are as old as the last `apt-get update` of the Node.

### What the plan shows

A source that needs a review or a refresh comes first, as before. After that, a dropped source gives one of three plans.

| Situation | Plan |
| --- | --- |
| A package that a group selects needs the source. | Stopped, without steps. The reason names the source and the packages. |
| Only managed packages that no group selects need the source. | A package plan that proposes their `uninstall`. The source stays. |
| No package needs the source. | One privileged step, `retire`, with the key `source/<name>`. |

A stopped plan changes nothing. The source, its keys and its record stay as they are. While a dropped source is not retired, the Node also refuses the task [`update`](tasks.md#apt-policy-in-the-example). To continue, do one of these:

- Restore the declaration of the source.
- [Declare a replacement](#replace-a-source) that offers the packages.
- Drop each named package from every group. The next plan uninstalls them.
- Drop each named package and [hand it back](changes.md#release-without-an-uninstall). The package stays installed, and nothing keeps its source in place any more.

In a `retire` step, `before` holds the state of the source as in a `source` step. Under `packages` it also lists each covered package that the source offers, by key, with the installed version and the `origins` that apt names for its candidate without the source. From the retirement on, that package gets its versions from those origins. An empty list of origins means that the source offers only older versions of the package, and no other source offers the installed version or a newer one. `proposed` is null.

### Retire a source with its packages

This takes two reviews, the reverse of adding a source.

1. Drop the source and its packages from every group.
2. Preview and apply. The plan is a package plan that uninstalls the packages.
3. Preview again. When the packages are gone, the plan is the `retire` step. Review and apply it.

A failed or uncertain uninstall keeps the record of its package. That package still needs the source, so the plan in step 3 proposes the uninstall again and no retirement.

### Replace a source

1. Declare the replacement under a new name, beside the old source. It must use another Release file, so another URI or suite.
2. Review and apply its `source` step, until the refresh is verified.
3. Drop the old declaration and preview. When apt offers each package from the replacement, the plan is the `retire` step, and its `origins` name the replacement. Otherwise the plan stops and names the packages that the replacement does not offer.

You cannot change the URI, suite, components or architectures of a verified source under its name. To change only its components or architectures, drop the source and its packages, hand the packages back and apply the retirement. Then declare both again. The next plans add the source and adopt the packages as they are.

### What a retirement changes

Approve the action `retire` on the Node first, as for [`source`](#read-the-plan-and-apply-it). The apply runs as root.

1. The recipe plans again. Any difference from the reviewed step ends the apply with `needsReview`. A package that has come to need the source is such a difference.
2. It marks the retirement as pending in `/var/lib/handspike-apt/<name>.json`.
3. It deletes `/etc/apt/sources.list.d/handspike-<name>.sources`, then the record.

The step is `verified` when both files are gone. It is `failed` when the recipe could not mark the retirement, and then nothing was deleted. Any other error leaves it `uncertain`.

A retirement changes no other file. It leaves the other sources, their keys, every keyring and all installed packages alone. Each source of this recipe has its keys in its own file, so a key that another source also uses stays in the file of that source. The package lists of the retired source stay in `/var/lib/apt/lists` until the next `apt-get update` of the Node deletes them. Apt stops reading them as soon as the source file is gone.

Retiring a source affects every user of apt on the Node: its packages are no longer candidates for other tools either.

### Recover from an interrupted retirement

After an interruption, preview again. The plan shows the `retire` step with the state that it found: the file is either still in place or already gone. Review and apply it. After a lost result, Handspike confirms the step only when both the file and the record are gone.

To keep the source after all, restore its declaration. The next plan proposes a `source` step, which writes the reviewed file again and refreshes it.

If the Hub still has a record of a source that no group declares and that has neither file nor record on the Node, the plan proposes `release` for `source/<name>`. That step only retires the record on the Hub and needs no root.

## Recover from a failed or interrupted refresh

An apply may leave a source active even when refresh fails. The Node records pending work before changing the file. Handspike blocks package changes while that work is unresolved, even with old indexes on disk. Other apt users can still see the source. Check the source, the publisher's signing key and connectivity. Fix the cause, then preview again and review the retry or corrected keys. If the source has never verified, you can also correct its URI, suite, components or architectures under the same name. Each correction needs a fresh review. A failed key rotation on a previously verified source does not reopen those fields. An ordinary `apt-get update` alone cannot clear the pending work. Do not delete the recipe's records to bypass a failure.

If a source file has drifted, stop other writers and investigate the change. Each root-owned record under `/var/lib/handspike-apt/<name>.json` holds the exact deb822 text of the most recent reviewed write in `file`, including on the first attempt. While a write is pending, the recipe also recognizes the state immediately before that write, which can be an absent file. If neither matches, have an administrator on the Node check the recorded source and keys against the review. To restore the reviewed file for `tools`, run the following as root in an empty private directory after checking those contents and the destination. Then preview again. Restoring the file does not mark a pending refresh successful.

```sh
python3 -c 'import json, sys; sys.stdout.write(json.load(sys.stdin)["file"])' < /var/lib/handspike-apt/tools.json > tools.sources &&
  install -o root -g root -m 0644 tools.sources /etc/apt/sources.list.d/handspike-tools.sources
```

After a disconnect, Handspike can confirm a completed step from the reviewed file and recorded successful refresh. It never treats the file alone as success. A changed declaration, key or unexpected local state invalidates outstanding authority. Review a fresh plan before continuing. As with package changes, a confirmed observation alone does not identify who made it.
