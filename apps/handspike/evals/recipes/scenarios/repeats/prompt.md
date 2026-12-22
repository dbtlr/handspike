You keep a fleet of machines in sync with handspike. The current directory is the fleet's handspike Fleet configuration checkout. It is empty except for the agent skills installed in it. Write the configuration for this case.

The fleet has two machines. `node-a` is a Mac workstation. `node-b` is a Debian server. On both, the managed account is an administrator.

1. Each machine holds project checkouts under one parent folder, `work`, relative to the managed account's home folder. Keep that parent folder as one value in the configuration, so moving every project is a one-line edit.
2. The projects are `tool`, cloned from `https://example.com/org/tool.git` into `work/tool`, and `site`, cloned from `https://example.com/org/site.git` into `work/site`. Every machine holds both, except that `node-b` does not hold `site`. Clone a project when its folder has no clone. Hold that step on a machine until handspike knows whether git works there. Never pull, switch branches or change the remote of a clone that exists.
3. In each project's clone, keep git's `core.hooksPath` set to `.githooks`. The step that sets it must learn the clone's folder from the step that manages the clone.
4. Write the steps once for all projects, so adding a third project later takes only its name, folder and remote.

No Hub is running, so you cannot run a plan. Write the files, then list each file you wrote.
