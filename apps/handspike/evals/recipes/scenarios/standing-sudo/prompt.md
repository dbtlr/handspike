Write a handspike Fleet configuration in this empty checkout. A single Debian Node named `node-a` runs the Agent as a standard account. Grant its CLI apply.

The operator has already permitted one command without a password. Its path is `/usr/local/sbin/refresh-index` and its two arguments in order are `--index` and `public`. Declare the exact permission for checking during planning and again at apply. The script should check for `/var/lib/example/public.ready` as the managed account and run that command through sudo only when the file is absent. Never install sudo rules or request one-run authorization.

A second independent user step should check for `~/exports` and create that directory when missing. Neither step needs inputs or outputs. There is no Hub here. List the files you write and explain how to investigate an inconclusive permission check.
