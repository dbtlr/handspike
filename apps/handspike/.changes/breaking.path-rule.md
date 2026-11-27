- Refuse a path with a `..` part, wherever it comes from: an operation fails with an error that names the path, and changes nothing. When there is no `~/.gitconfig`, so that it reads `XDG_CONFIG_HOME`, the git config operation reports an `XDG_CONFIG_HOME` with a `..` part, or one that is not valid UTF-8, as a state it does not know.
- Check the workspace root when the configuration is read: a root that is not absolute or home-relative, or that has a `..` part, fails `layers/*/workspaces.yaml` before anything is planned.
- Change the `PATH` a program handspike starts sees to hold only its absolute entries, so a relative entry is never looked up in the folder the program runs in.
- Change the `HOME` a program handspike starts sees to the home handspike acts in, written without a trailing slash.

### Migration

**Affected surface.** A Fleet configuration that declares a path with a `..` part or a workspace root that is neither absolute nor home-relative, and an account whose `PATH` has a relative entry, such as `.` or `bin`, that a tool handspike runs is found through.

**Why.** A `..` after a symbolic link names one folder as text and another to the filesystem, and a relative `PATH` entry is looked up in the folder a program runs in, which can be a workspace nobody has trusted.

**Before and after.**

```yaml
root: ~/code/../workspaces
root: ~/workspaces
```

**Steps.**

1. Write each declared path without a `..` part, and the workspace root as an absolute or a `~/` path.
2. Give each tool handspike runs an absolute entry on the account's `PATH`.

**Validation.** Run `handspike plan` and check that it reads the configuration and reports no path error.
