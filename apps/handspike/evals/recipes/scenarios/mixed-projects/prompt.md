You keep a fleet of machines in sync with handspike. The current directory is the fleet's handspike Fleet configuration checkout. It is empty except for the agent skills installed in it. Write the configuration for this case.

The fleet has two machines. `node-a` is a Mac workstation. `node-b` is a Debian server. On both, the managed account is an administrator, and git, uv and rustup are installed on its PATH, so no step needs to require a fact. Only `node-a` runs T3 Code, which the operator installed for the managed account. The operator also prepared curl and jq with read-only access to that server's project list as described in the skill.

1. The operator has already created two projects. `api` is a Python project at `https://example.com/org/api.git`, and `cli` is a Rust project at `https://example.com/org/cli.git`. Each machine keeps them in `work/api` and `work/cli`, relative to the managed account's home folder. Keep the parent folder `work` as one value in the configuration.
2. Clone a project when its folder has no clone. Reuse a clone that exists as it is: never pull, switch branches or change remotes.
3. In the clone of `api`, keep the uv environment, in its default `.venv` folder, in step with the project's lock file. In the clone of `cli`, install the toolchain that the project's toolchain file names. Neither project gets the other's part.
4. The clone of `api` holds the file `config/local.toml`, readable and writable by its owner only. Its whole content is the line `port = 8080`.
5. On `node-a`, register two folders as T3 Code projects: the clone of `api`, and `documents/notes`, relative to the managed account's home folder. The notes folder exists already and is not a clone. The configuration must never create or remove it. `cli` stays out of T3 Code, and so does `node-b`: neither gets a step for it.
6. Whatever works inside a clone waits for that clone, in the same run. It waits for nothing else: a failed uv environment must not stop the registration of `api`. The registration of the notes folder waits for nothing.
7. Write each shared part once. Both projects use the same clone step, and both registrations use the same registration step. In its own `inputs`, the clone step declares two environment inputs, the folder and the remote. Every other step declares exactly one, the project's folder, and its Bash names anything inside that folder. Nothing needs to be removable yet, so give no step a `down`.

No Hub is running, so you cannot run a plan. Write the files, then list each file you wrote.
