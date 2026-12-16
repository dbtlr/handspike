You keep a fleet of machines in sync with handspike. The current directory is the fleet's handspike Fleet configuration checkout. It is empty except for the agent skills installed in it. Write the configuration for this case.

The fleet has three machines. `node-a` is a Mac laptop. `node-b` is a Debian file server, and `node-c` is a Debian build server. On every machine, the managed account is an administrator.

1. Every Debian machine needs the apt package `curl`, kept at its newest release.
2. Every Debian machine needs the apt package `htop`, installed at whatever version apt gives and never upgraded by handspike on its own.
3. The apt package `telnet` was installed on the Debian machines earlier and is no longer wanted. Remove it there.
4. On `node-b`, an operator must authorize every apt change. On `node-c`, the sudo rules already let the managed account run `apt-get` without a password, so its apt changes must go out without waiting for an operator.
5. Every machine needs Node.js 22 through mise. Follow 22.x on apply using the short selector "22".
6. On every Debian machine, follow apt’s preferred `git` release only within the comparison range ">=1:2.40 <1:3".
7. On both Debian machines, pin apt’s `example-tool` to the exact Debian version "1:2.0-2~deb13".

No Hub is running, so you cannot run a plan. Write the files, then list each file you wrote.
