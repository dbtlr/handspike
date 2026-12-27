- Replace the configuration engine and its CLI and MCP commands with fresh pairing and Node status.

### Migration

**Affected surface.** All three programs, configuration formats, credentials and stores.

**Why.** The programs now have a single job, establishing and reporting Node connectivity.

**Before and after.** Earlier commands planned and applied configuration. The CLI now reads connection status.

**Steps.** Start a new Hub in a fresh directory and pair each test Node. No conversion is available. Leave existing data untouched.

**Validation.** Run `handspike status --state ./hub` and check the Node’s last contact.
