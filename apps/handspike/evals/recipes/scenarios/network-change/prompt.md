Write a Handspike Fleet configuration for one Debian Node named `node-a`. Its Agent runs as a standard user and its CLI may apply changes.

The managed account already has a tool that changes the route to the Hub. Use a script step to check the route with `/usr/local/bin/example-route check` and apply it with `/usr/local/bin/example-route enable`. The check uses Handspike’s standard exit codes. The step needs no inputs, outputs, sudo or special timeouts. Require fresh connection verification after the route changes.

Only write the recipe. Explain how to approve it and how to recover after a failed check on a Node without managed SSH.
