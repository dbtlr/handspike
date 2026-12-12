- Refuse a path with a `..` part, wherever it comes from: an operation fails with an error that names the path, and changes nothing.
- Change the `PATH` a program handspike starts sees to hold only its absolute entries, so a relative entry is never looked up in the folder the program runs in.
- Change the `HOME` a program handspike starts sees to the home handspike acts in, written without a trailing slash.

### Migration

**Affected surface.** A Fleet configuration that declares a path with a `..` part, and an account whose `PATH` has a relative entry, such as `.` or `bin`, that a tool handspike runs is found through.

**Why.** A `..` after a symbolic link names one folder as text and another to the filesystem, and a relative `PATH` entry is looked up in the folder a program runs in, which can be a workspace nobody has trusted.

**Before and after.**

```sh
PATH=bin:/usr/bin
PATH="$HOME/bin:/usr/bin"
```

**Steps.**

1. Write each declared path without a `..` part.
2. Give each tool handspike runs an absolute entry on the account's `PATH`.

**Validation.** Run `handspike plan` and check that it reads the configuration and reports no path error.
