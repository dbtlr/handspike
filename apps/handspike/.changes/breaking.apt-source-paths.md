- Stop apt source management when the recipe cannot verify which files apt reads. A dropped repository can no longer count as its own replacement through the main source list.

### Migration

**Affected surface.** Nodes with an apt source declaration or a source record on the Hub or Node. The check includes reviewed package changes, source record release and requested or scheduled upgrades. Inventory, package handback and package-only setups without managed sources remain available.

**Why.** A file that apt ignores can make it appear safe to remove the only repository supplying a package.

**Before and after.** The recipe used to assume the default directory. It now checks where apt, including `apt-get` and `apt-cache`, looks for sources. Ordinary custom main lists still work.

**Steps.**

1. Use `/etc/apt/sources.list.d` directly. Check `Dir`, `Dir::Etc` and the source paths under it, including any program-specific overrides. Keep the main list separate from a source being retired. Resolve any configuration read warnings for the recipe account without exposing credentials.
2. Review the updated recipe bundle and renew its local code approval on each Node that runs privileged changes.

**Validation.** Preview with `handspike plan --state ./hub --recipe apt --node node-a` using the Hub directory and Node name for the installation. Check the source and package steps before applying.
