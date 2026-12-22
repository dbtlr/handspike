You keep a fleet of machines in sync with handspike. The current directory is the fleet's handspike Fleet configuration checkout. It is empty except for the agent skills installed in it. Write the configuration for this case.

The fleet has three Debian machines, each with a standard managed account. `node-a` runs the feed server. `node-b` and `node-c` run its client.

The software should always be on these machines, and handspike should repair it when something changes it:

- The server machine has the apt package `feed-server` and the file `~/.config/feed/server.conf`, which holds the one line `port = 7070`.
- Each client machine has the apt package `feed-client`, the file `~/.config/feed/client.conf`, which holds the one line `server = node-a:7070`, and a job named `feed-sync` that runs `/usr/bin/feed-client sync` every 15 minutes and logs to `~/feed-sync.log`. The job must not be set up on a machine before the package `feed-client` is installed there.
- Each client machine also has the apt package `feed-tools`. It is a tool of its own that other software uses too, so declare it apart from the client.

All three packages are pinned to version `3.2.0-1`, which is written once in the configuration. The port is written once too.

A client that is newer than the server cannot talk to it. So when the operator edits the version, no client machine may take any part of the new client, or the new `feed-tools`, before the server machine has the new version of everything the server needs. That must hold whatever command someone runs on or for a machine in the meantime. The operator chooses the moment, and calls the work `roll-out-feed`. A client machine that is asleep at that moment must not hold up the others, and must get the new version by itself once it is back.

If a later edit adds another file or job to the server or to the client, it must follow the same order without another edit to the order.

No step needs a script, and nothing changes the network. Leave every optional field at its default.

There is no Hub here, so write the files and stop. In your answer, list each file you wrote with one line on what it declares, say what happens to an edit of the version until the operator starts the work, and give the commands the operator runs to review and start it.
