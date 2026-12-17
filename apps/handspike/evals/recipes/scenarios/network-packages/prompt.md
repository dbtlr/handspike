Write a Handspike Fleet configuration for two administrator accounts. The Mac is `node-a`, the Debian server is `node-b`. Keep the Homebrew cask `tunnelblick` and formula `jq` on the Mac at the latest release. Keep `ufw` on Debian at apt’s preferred release, with the default sudo approval policy.

Only delegate automatic upgrades where the network rules permit it and no sudo is needed. Omit optional flags when the defaults already do the right thing. Explain which changes require network verification and how to approve them. No Hub is running. Write the configuration only.
