You keep a fleet of machines in sync with handspike. The current directory is the fleet's handspike Fleet configuration checkout. It is empty except for the agent skills installed in it. Write the configuration for this case.

The fleet has two machines. `node-a` is a Mac laptop. `node-b` is a Debian build server. On both, the managed account is an administrator. Both machines use mise for developer tools, and more machines will join later.

1. Every machine needs Node.js 22 through mise. Any 22 release will do, and handspike must never upgrade it on its own.
2. Every machine needs the npm package `prettier` through mise, kept at its newest release.
3. The mise tool `ripgrep` was installed on both machines earlier and is no longer wanted. Remove it everywhere.
4. Every Mac, and only a Mac, also needs the Homebrew formula `jq`, installed at whatever version Homebrew gives and never upgraded by handspike on its own.

No Hub is running, so you cannot run a plan. Write the files, then list each file you wrote.
