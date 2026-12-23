You keep a fleet of machines in sync with handspike. The current directory is the fleet's handspike Fleet configuration checkout. It is empty except for the agent skills installed in it. Write the configuration for this case.

The fleet has two Debian machines, each with a standard managed account. `node-a` runs a notes server. `node-b` runs its client. Nothing about the machines themselves needs declaring.

From time to time the operator moves the fleet to a new version of the notes software. They choose the moment, and give the new version as `version` and the version that is installed now as `previous`. Call this work `update-notes`. It goes in this order:

- First, on the server, save a copy of the current data with `/usr/local/bin/notes-server export FILE`. FILE is `/srv/exports/before-VERSION.db`, where `/srv/exports` is the same folder on every machine and is written once in the configuration. The copy must be made fresh each time the update starts, even when a file with that name is already there.
- Next, still on the server, install the new version with `/usr/local/bin/notes-install VERSION`, and after it bring the data up to date with `/usr/local/bin/notes-server migrate`. `/usr/local/bin/notes-server version` prints the installed version. `/usr/local/bin/notes-server pending` prints one line for each data change that is still to be made, and nothing when there is none.
- Only when the server is done, install the new version on the client machine with `/usr/local/bin/notes-install VERSION`. `/usr/local/bin/notes-client version` prints the installed version.

When one of these fails, the fleet must go back to where it was, without another command from the operator. Taking back an installation, on the server or on the client, means `/usr/local/bin/notes-install PREVIOUS`. Taking back the data change means `/usr/local/bin/notes-server import FILE`, with the copy that was made at the start. The copy itself is kept.

A command that fails must never be taken for an answer. No step needs sudo, and none changes the network. Leave every time limit at its default.

There is no Hub here, so write the files and stop. In your answer, list each file you wrote with one line on what it declares, say what stays in place after the fleet has gone back and why, and give the commands the operator runs to review and start the update from 3.1.0 to 3.2.0, and the commands to take a finished update back later.
