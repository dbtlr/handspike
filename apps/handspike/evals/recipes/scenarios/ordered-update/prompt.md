You keep a fleet of machines in sync with handspike. The current directory is the fleet's handspike Fleet configuration checkout. It is empty except for the agent skills installed in it. Write the configuration for this case.

The fleet has three Debian machines, each with a standard managed account. `node-a` runs a notes server. `node-b` and `node-c` run its client. Nothing about the machines themselves needs declaring.

From time to time the operator moves the whole fleet to a new version of the notes software. They choose the moment and the version, and give the version as `version`. Call this work `update-notes`. It goes in this order:

- First, on the server, save a copy of the current data with `/usr/local/bin/notes-server export FILE`. FILE is `/srv/exports/before-VERSION.db`, where `/srv/exports` is the same folder on every machine and is written once in the configuration. The copy must be made fresh each time the update starts, even when a file with that name is already there.
- Next, still on the server, install the new version with `/usr/local/bin/notes-install VERSION`, and after it bring the data up to date with `/usr/local/bin/notes-server migrate`. `/usr/local/bin/notes-server version` prints the installed version. `/usr/local/bin/notes-server pending` prints one line for each data change that is still to be made, and nothing when there is none. If the operator has to start over from the installation, the copy from the start must not be made again.
- Only when the server is done, install the new version on both client machines with `/usr/local/bin/notes-install VERSION`. `/usr/local/bin/notes-client version` prints the installed version. Both can go at the same time.

A command that fails must never be taken for an answer. No step needs sudo, and none changes the network. Leave every time limit at its default.

There is no Hub here, so write the files and stop. In your answer, list each file you wrote with one line on what it declares, say which steps repeat their work each time and why, and give the commands the operator runs to review and start the update to version 3.2.0.
