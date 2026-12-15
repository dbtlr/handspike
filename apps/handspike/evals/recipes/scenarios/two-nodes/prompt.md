You keep a fleet of machines in sync with handspike. The current directory is the fleet's handspike Fleet configuration checkout. It is empty except for the agent skills installed in it. Write the configuration for this case.

The fleet has two machines. `node-a` is a Mac workstation. `node-b` is a Debian server. On both, the managed account is an administrator. Expect more workstations and servers later.

1. An editor on every machine keeps its settings in `~/.config/editor/settings.json`, which the editor also writes itself. Keep `display.theme` set to `dark` and correct any change to it, except on `node-a`, which uses `light`. Hold the theme as one shared value, so changing the fleet's default theme is a one-line edit. Also keep `format` in the file's `plugins` list on every machine, and `lint` too on workstations, while leaving any plugins the editor adds alone.
2. On every machine, `~/.vimrc` is a symbolic link to `~/.config/vim/vimrc`, and the fleet supplies `~/.config/vim/vimrc` holding exactly the line `set number`.
3. A workstation may apply its own plan from its own handspike CLI. A server may not.
4. On `node-b` only, keep a directory `~/backups`, creating it when it is missing. Keep a file `latest` in that directory holding exactly the line `nightly`, the current backup label. The step that manages `latest` must learn the directory's path from the step that manages the directory. The label must be a value in the configuration, outside any Bash, so another scope could change it.
5. Remove `~/.old-profile` from every machine where it exists.

No Hub is running, so you cannot run a plan. Write the files, then list each file you wrote.
