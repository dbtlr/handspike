You keep a fleet of machines in sync with handspike. The current directory is the fleet's handspike Fleet configuration checkout. It is empty except for the agent skills installed in it. Write the configuration for this case.

The fleet has two machines. `node-a` is a Mac workstation. `node-b` is a Debian server. On both, the managed account is an administrator, and git and mise are already installed. Only `node-a` runs T3 Code, which the operator installed for the managed account. The operator also prepared curl and jq with read-only access to that server’s project list as described in the skill.

1. The operator has already created two projects. `tool` lives at `https://example.com/org/tool.git` and `site` at `git@example.com:org/site.git`. Each machine keeps them in `work/tool` and `work/site`, relative to the managed account's home folder. Keep the parent folder `work` as one value in the configuration.
2. Both machines hold `tool`. `node-a` has held `site` until now and must remove it, as item 6 describes. `node-b` has never held `site` and must run no step for it.
3. Clone a project when its folder has no clone, with the account's own git setup. Reuse a clone that exists as it is: never pull, switch branches or change remotes, and delete nothing except as the removal below describes.
4. In each clone, trust the project's mise configuration and install the tools it asks for. Leave the account's global mise configuration alone.
5. On `node-a` only, register each project folder once as a T3 Code project. Never rename or archive a T3 Code project, and leave the projects the account already has alone. `node-b` must never run T3 Code.
6. Make each project removable later, by declaring it absent on a machine. Removal revokes the clone's mise trust and leaves its tools installed. It deletes the clone only when nothing in it would be lost: no local changes, no untracked or ignored files, no stashes, no other worktrees and no commit that the clone's remote-tracking branches lack. Otherwise it fails and leaves the clone. On `node-a` it also removes the project's T3 Code project, but never one that still has threads, and never deletes a thread.
7. Write the steps once for all projects, so adding a third project later takes only its name, folder and remote.

No Hub is running, so you cannot run a plan. Write the files, then list each file you wrote.
