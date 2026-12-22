You keep a fleet of machines in sync with handspike. The current directory is the fleet's handspike Fleet configuration checkout. It is empty except for the agent skills installed in it. Write the configuration for this case.

The fleet has two machines. `node-a` is a Mac workstation. `node-b` is a Debian server. On both, the managed account is an administrator, git and uv are installed on its PATH, so no step needs to require a fact, and the account runs T3 Code. The operator also prepared curl and jq with read-only access to each T3 Code server's project list as described in the skill.

1. The operator has already created the Python project `api` at `https://example.com/org/api.git`. Each machine keeps it in `work/api`, relative to the managed account's home folder. Clone it when its folder has no clone. Reuse a clone that exists as it is: never pull, switch branches or change remotes.
2. In the clone, keep the uv environment, in its default `.venv` folder, in step with the project's lock file.
3. `node-b` registers two folders as T3 Code projects: the clone of `api`, and `documents/notes`, relative to the managed account's home folder. The notes folder exists already and is not a clone.
4. `node-a` has registered the same two folders until now. It must now remove the T3 Code project of `api`, but never one that still has threads, and never delete a thread. It keeps the clone and its uv environment.
5. `node-a` must also stop managing the T3 Code project of the notes folder, and leave that project in T3 Code as it is.
6. Whatever works inside the clone waits for the clone, in the same run, and for nothing else. The registration of the notes folder waits for nothing.
7. Write each part once, for both machines and for both registrations. In its own `inputs`, the clone step declares two environment inputs, the folder and the remote. Every other step declares exactly one, the project's folder, and its Bash names anything inside that folder. Only the registration needs to be removable, so give no other step a `down`.

No Hub is running, so you cannot run a plan. Write the files, then list each file you wrote.
