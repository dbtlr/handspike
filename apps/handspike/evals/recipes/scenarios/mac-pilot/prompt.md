You keep a fleet of machines in sync with handspike. The current directory is the fleet's handspike Fleet configuration checkout. It is empty except for the agent skills installed in it. Write the configuration for this case.

A new Mac named `node-a` joins the fleet. Its account is a standard user, with no administrator rights. The person at that Mac must be able to apply its plan from the Mac's own handspike CLI.

Every Mac in this fleet should have:

- the Homebrew formula `hello`, installed at whatever version Homebrew gives, and never upgraded by handspike on its own;
- `~/.vimrc`, holding exactly the line `set number`, readable and writable by its owner alone;
- `~/.inputrc`, holding exactly the line `set editing-mode vi`, with mode 644.

No Hub is running, so you cannot run a plan. Write the files, then list each file you wrote.
