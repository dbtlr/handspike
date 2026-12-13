- Preserve concurrent saves when applying file, link and shared settings changes. If another save prevents restoration, the failed operation reports the recovery path separately from the run backup. Readers may briefly see an empty path during replacement.
- Reject symbolic links in source paths from `layers/` down, including links within the checkout.

### Migration

**Affected surface.** Fleet configurations that use a symbolic link for a source file or directory under `layers/`, or for `layers/` itself.

**Why.** Following a link can read material outside the Fleet configuration or lead back to a directory the Hub already visited.

**Before and after.** A link at `layers/base/files/.profile` used to supply the target's contents. Put those contents in a regular file there. To create a link on the Node instead, declare `"~/.profile": {link: "~/.config/profile"}` in `layers/base/files.yaml` and omit the source file.

**Steps.** Replace linked source directories with ordinary directories. For each linked source file, supply a regular file or declare the Node link in `files.yaml`.

**Validation.** Run `handspike plan` and check that each destination has the intended content or link target.
