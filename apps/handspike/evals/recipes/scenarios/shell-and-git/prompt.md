You keep a fleet of machines in sync with handspike. The current directory is the fleet's handspike Fleet configuration checkout. It is empty except for the agent skills installed in it. Write the configuration for this case.

The fleet has two machines. `node-a` is a Mac for development work. `node-b` is a Debian server that does no development. On both, the managed account is an administrator. The people who use these machines, and the tools they install, add lines of their own to `~/.zprofile`, `~/.zshrc`, `~/.profile` and `~/.bashrc`, and `git` and `gh` write to `~/.gitconfig`. Nothing they add may be lost or reported as a change.

1. A login shell of zsh and of bash loads one file of the fleet's, `~/.config/fleet-shell/env.sh`. On every machine its first line is `export EDITOR=vi`. Its second line is `export HOMEBREW_NO_ENV_HINTS=1` on every Mac. Its third line is `export GOPATH="${HOME}/go"` on every development machine.
2. An interactive zsh loads `~/.config/fleet-shell/zshrc`, and an interactive bash loads `~/.config/fleet-shell/bashrc`. The first line of `zshrc` is `setopt share_history` and the first line of `bashrc` is `shopt -s histappend`. In both, the second line is `alias gs='git status'` on every development machine. Write that line once for both files. A login bash on a Mac loads `bashrc` too.
3. In each of the three files, a line that does not apply to a machine is empty there, and the file has no other lines. When a machine stops being a development machine, its lines go at the next apply, with no other edit.
4. In the account's own Git configuration, `init.defaultBranch` is `main` on every machine and `fetch.prune` is `true` on every development machine. Hold that work on a machine until handspike knows whether Git works there. It must be possible to remove a key from the machines later by editing only that key's declaration.

Write the Bash that loads a file once, and the Bash that sets a Git key once. The step that loads a file takes exactly two inputs: the names of the startup files in the order the shell tries them, separated by spaces, and the fleet file's path relative to the home folder, without `~/`. Give it no `down`.

No Hub is running, so you cannot run a plan. Write the files, then list each file you wrote.
